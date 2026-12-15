import { useCanvasPreview } from "./use-canvas-preview"
import { useState } from "react"
import type { SessionMeta } from "./types"
import { compareDesignSessionOrder } from "../../../../shared/design-session-order"

function getPathName(filePath: string | null): string {
  if (!filePath) return ""
  return filePath.split(/[\\/]/).filter(Boolean).pop() ?? filePath
}

function getSessionKindLabel(kind: SessionMeta["kind"] | undefined): string {
  if (kind === "canvas") return "矢量画布"
  if (kind === "import_url") return "URL 导入"
  if (kind === "import_html") return "HTML 导入"
  if (kind === "prototype_zip") return "原型导入"
  return "Prompt"
}

function CanvasGalleryPreview({ meta }: { meta: SessionMeta }) {
  const preview = useCanvasPreview(meta.id, meta.canvas?.previewRevision)
  return preview ? <img src={preview} alt="矢量画布预览" className="h-full w-full object-contain" /> :
    <span className="text-muted-foreground">矢量画布</span>
}

export function DesignGallery({
  sessionIndex,
  onOpen,
  onNew,
  onDelete,
  workspacePath,
  workspaceLoading,
  onSelectWorkspace,
  onManageSystems,
  onBrowseMarket
}: {
  sessionIndex: SessionMeta[]
  onOpen: (id: string) => void
  onNew: () => void
  onDelete: (id: string) => void
  workspacePath: string | null
  workspaceLoading: boolean
  onSelectWorkspace: () => void
  onManageSystems: () => void
  onBrowseMarket?: () => void
}) {
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)

  function fmt(ts: number) {
    const d = new Date(ts)
    const now = new Date()
    const diffDays = Math.floor((now.getTime() - d.getTime()) / 86400000)
    if (diffDays === 0) return "今天 " + d.toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" })
    if (diffDays === 1) return "昨天"
    if (diffDays < 7)  return `${diffDays} 天前`
    return d.toLocaleDateString("zh-CN", { month: "short", day: "numeric" })
  }

  return (
    <div style={{
      display: "flex", flexDirection: "column", height: "100%",
      fontFamily: "'Inter', -apple-system, BlinkMacSystemFont, sans-serif",
      background: "var(--background-secondary)",
    }}>
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between",
        padding: "0 28px", height: 56, background: "var(--background-secondary)", flexShrink: 0,
        borderBottom: "1px solid var(--border)",
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <div style={{
            width: 30, height: 30, borderRadius: "50%",
            background: "var(--primary)",
            display: "flex", alignItems: "center", justifyContent: "center",
            color: "var(--primary-foreground)", fontSize: 15,
          }}>✦</div>
          <span style={{ fontSize: 17, fontWeight: 600, color: "var(--foreground)" }}>My Designs</span>
          {sessionIndex.length > 0 && (
            <span style={{
              fontSize: 12, color: "var(--muted-foreground)",
              background: "var(--border)", borderRadius: 99,
              padding: "2px 8px", fontWeight: 500,
            }}>{sessionIndex.length}</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          {onBrowseMarket && (
            <button
              type="button"
              onClick={onBrowseMarket}
              style={{ padding: "8px 12px", fontSize: 13, background: "var(--background-elevated)", color: "var(--foreground)", border: "1px solid var(--border)", borderRadius: 10, cursor: "pointer", fontFamily: "inherit" }}
            >浏览设计市场</button>
          )}
          <button
            type="button"
            onClick={onManageSystems}
            style={{ padding: "8px 12px", fontSize: 13, background: "var(--background-elevated)", color: "var(--foreground)", border: "1px solid var(--border)", borderRadius: 10, cursor: "pointer", fontFamily: "inherit" }}
          >设计系统库</button>
          <button
            onClick={onSelectWorkspace}
            disabled={workspaceLoading}
            style={{
              display: "flex", alignItems: "center", gap: 6,
              maxWidth: 260,
              padding: "7px 12px",
              fontSize: 12, fontWeight: 600,
              background: "var(--background-elevated)",
              color: "var(--foreground)",
              border: `1px solid ${workspacePath ? "var(--border)" : "var(--status-warning)"}`,
              borderRadius: 10, cursor: workspaceLoading ? "default" : "pointer",
              fontFamily: "inherit", opacity: workspaceLoading ? 0.7 : 1,
            }}
            title={workspacePath ? workspacePath : "选择工作目录"}
          >
            <span style={{ fontSize: 12 }}>📁</span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {workspaceLoading ? "选择中..." : workspacePath ? getPathName(workspacePath) : "选择工作目录"}
            </span>
          </button>
          <button
            onClick={onNew}
            style={{
              display: "flex", alignItems: "center", gap: 7,
              padding: "8px 20px", fontSize: 14, fontWeight: 600,
              background: "var(--foreground)", color: "var(--background)",
              border: "none", borderRadius: 10, cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            <span style={{ fontSize: 16, lineHeight: 1 }}>+</span>
            新建设计
          </button>
        </div>
      </div>

      <div style={{
        flex: 1, overflowY: "auto", padding: "32px 28px",
      }}>
        {sessionIndex.length === 0 ? (
          <div style={{
            display: "flex", flexDirection: "column", alignItems: "center",
            justifyContent: "center", height: "100%", gap: 20,
            color: "var(--muted-foreground)",
          }}>
            <div style={{
              width: 72, height: 72, borderRadius: 20,
              background: "var(--background-elevated)", border: "2px dashed var(--border)",
              display: "flex", alignItems: "center", justifyContent: "center",
              fontSize: 28, color: "var(--muted-foreground)",
            }}>✦</div>
            <div style={{ textAlign: "center" }}>
              <p style={{ fontSize: 16, fontWeight: 600, color: "var(--foreground)", margin: "0 0 6px" }}>还没有设计记录</p>
              <p style={{ fontSize: 13, color: "var(--muted-foreground)", margin: 0 }}>点击「新建设计」开始创作</p>
            </div>
            <button
              onClick={onNew}
              style={{
                padding: "10px 28px", fontSize: 14, fontWeight: 600,
                background: "var(--primary)", color: "var(--primary-foreground)",
                border: "none", borderRadius: 10, cursor: "pointer",
                fontFamily: "inherit",
              }}
            >新建设计</button>
          </div>
        ) : (
          <div style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))",
            gap: 18,
          }}>
            <button
              onClick={onNew}
              style={{
                aspectRatio: "4/3",
                display: "flex", flexDirection: "column",
                alignItems: "center", justifyContent: "center", gap: 10,
                background: "var(--background-elevated)", border: "2px dashed var(--border)",
                borderRadius: 16, cursor: "pointer", fontFamily: "inherit",
                transition: "border-color 0.15s, box-shadow 0.15s",
                color: "var(--muted-foreground)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "var(--primary)"
                e.currentTarget.style.boxShadow = "0 4px 20px rgba(204,120,92,0.12)"
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "var(--border)"
                e.currentTarget.style.boxShadow = "none"
              }}
            >
              <span style={{
                width: 42, height: 42, borderRadius: "50%",
                background: "var(--background-secondary)", border: "1px solid var(--border)",
                display: "flex", alignItems: "center", justifyContent: "center",
                fontSize: 22, color: "var(--muted-foreground)",
              }}>+</span>
              <span style={{ fontSize: 13, fontWeight: 600 }}>新建设计</span>
            </button>

            {[...sessionIndex].sort(compareDesignSessionOrder).map((meta) => (
              <div
                key={meta.id}
                data-design-session-id={meta.id}
                onClick={() => onOpen(meta.id)}
                onMouseEnter={() => setHoveredId(meta.id)}
                onMouseLeave={() => setHoveredId(null)}
                style={{
                  aspectRatio: "4/3",
                  position: "relative",
                  background: "var(--background-elevated)",
                  borderRadius: 16,
                  border: "1px solid var(--border)",
                  cursor: "pointer",
                  overflow: "hidden",
                  boxShadow: hoveredId === meta.id
                    ? "0 8px 32px rgba(0,0,0,0.12)"
                    : "0 1px 4px rgba(0,0,0,0.06)",
                  transition: "box-shadow 0.15s",
                  display: "flex", flexDirection: "column",
                }}
              >
                <div style={{
                  flex: 1, background: "var(--background-secondary)",
                  backgroundImage: "radial-gradient(circle, var(--border) 1px, transparent 1px)",
                  backgroundSize: "18px 18px",
                  display: "flex", alignItems: "center", justifyContent: "center",
                  padding: 14,
                }}>
                  {meta.kind === "canvas" ? <CanvasGalleryPreview meta={meta} /> : meta.thumbnailText ? (
                    <div style={{
                      width: "100%",
                      height: "100%",
                      borderRadius: 10,
                      background: "var(--background-elevated)",
                      border: "1px solid var(--border)",
                      padding: 12,
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      overflow: "hidden",
                    }}>
                      <div style={{ fontSize: 11, lineHeight: 1.45, color: "var(--foreground)", textAlign: "left" }}>
                        {meta.thumbnailText}
                      </div>
                      {meta.designSystemName && (
                        <div style={{ fontSize: 10, color: "var(--muted-foreground)", marginTop: 8, textAlign: "left" }}>
                          {meta.designSystemCategory ? `${meta.designSystemCategory} · ` : ""}{meta.designSystemName}
                        </div>
                      )}
                    </div>
                  ) : (
                    <span style={{ fontSize: 28, opacity: 0.25 }}>✦</span>
                  )}
                </div>

                <div style={{
                  padding: "10px 14px",
                  borderTop: "1px solid var(--border)",
                  background: "var(--background-elevated)",
                }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, marginBottom: 5, color: "var(--primary)" }}>
                    {meta.generationState === "generating" ? "● 生成中" :
                     meta.generationState === "asking" ? "● 正在整理问题" :
                     meta.generationState === "waiting_approval" ? "● 等待授权" :
                     meta.generationState === "questions_ready" ? "等待回答" :
                     meta.generationState === "done" ? "已完成" :
                     meta.generationState === "error" ? "生成失败" :
                     meta.generationState === "interrupted" ? "已中断" :
                     meta.generationState === "cancelled" ? "已停止" : ""}
                    {meta.unread && <span style={{ color: "var(--primary)" }}>有新动态</span>}
                  </div>
                  {meta.kind && meta.kind !== "prompt" && (
                    <div style={{ marginBottom: 6 }}>
                      <span style={{
                        display: "inline-flex",
                        alignItems: "center",
                        padding: "2px 8px",
                        borderRadius: 999,
                        fontSize: 10,
                        fontWeight: 700,
                        color: "var(--foreground)",
                        background: "var(--background)",
                        border: `1px solid ${meta.kind === "import_url" ? "color-mix(in srgb, var(--status-warning) 35%, var(--border))" : "color-mix(in srgb, var(--status-info) 35%, var(--border))"}`,
                      }}>
                        {getSessionKindLabel(meta.kind)}
                      </span>
                    </div>
                  )}
                  <div style={{
                    fontSize: 13, fontWeight: 600, color: "var(--foreground)",
                    overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                    marginBottom: 3,
                  }} title={meta.title}>
                    {meta.title || "无标题设计"}
                  </div>
                  <div style={{ fontSize: 11, color: "var(--muted-foreground)" }}>
                    {fmt(meta.updatedAt)}
                  </div>
                </div>

                {hoveredId === meta.id && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation()
                      setConfirmDeleteId(meta.id)
                    }}
                    title="删除"
                    style={{
                      position: "absolute", top: 10, right: 10,
                      width: 28, height: 28, borderRadius: "50%",
                      background: "var(--background-elevated)",
                      border: "1px solid var(--border)",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      cursor: "pointer", fontSize: 14, color: "var(--muted-foreground)",
                      boxShadow: "0 1px 4px rgba(0,0,0,0.1)",
                    }}
                  >🗑</button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {confirmDeleteId && (
        <div
          className="bg-black/40"
          style={{
            position: "fixed", inset: 0,
            display: "flex", alignItems: "center", justifyContent: "center",
            zIndex: 9999,
          }}
          onClick={() => setConfirmDeleteId(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "var(--background-elevated)", border: "1px solid var(--border)", borderRadius: 16,
              padding: "28px 32px", width: 340,
              boxShadow: "0 12px 48px rgba(0,0,0,0.18)",
              fontFamily: "'Inter', -apple-system, sans-serif",
            }}
          >
            <h3 style={{ margin: "0 0 10px", fontSize: 16, fontWeight: 600, color: "var(--foreground)" }}>删除这个设计？</h3>
            <p style={{ margin: "0 0 24px", fontSize: 13, color: "var(--muted-foreground)", lineHeight: 1.6 }}>
              删除后无法恢复。
            </p>
            <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
              <button
                onClick={() => setConfirmDeleteId(null)}
                style={{
                  padding: "8px 20px", fontSize: 13, fontWeight: 500,
                  background: "var(--background-secondary)", border: "none", borderRadius: 8,
                  cursor: "pointer", fontFamily: "inherit", color: "var(--foreground)",
                }}
              >取消</button>
              <button
                onClick={() => { onDelete(confirmDeleteId); setConfirmDeleteId(null) }}
                style={{
                  padding: "8px 20px", fontSize: 13, fontWeight: 600,
                  background: "var(--destructive)", color: "var(--destructive-foreground)",
                  border: "none", borderRadius: 8, cursor: "pointer", fontFamily: "inherit",
                }}
              >删除</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
