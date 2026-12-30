import { memo, useEffect, useState } from "react"
import { ChevronDown, ChevronRight, Eye, Wrench } from "lucide-react"
import { getToolLabel } from "@/lib/tool-labels"
import { ModelRetryProgress } from "@/components/chat/ModelRetryProgress"
import type { DesignExecutionEvent, Message } from "./types"
import { DesignReasoning } from "./DesignReasoning"
import { QuestionRoundSummary } from "./QuestionRoundSummary"

const MAX_VISIBLE_TOOL_CALLS = 60
const MAX_VISIBLE_ASSISTANT_TEXT_EVENTS = 80
const DESIGN_TOOL_ERROR_CONTENT_RE =
  /(?:^|\n)\s*(?:Error\b|Cannot\b|Failed\b|Invalid\b|String not found\b|Multiple occurrences found\b|\[Hook blocked\])/i
const DESIGN_TOOL_MARKUP_TEXT_RE =
  /(?:[<＜]\s*[|｜]?DSML[|｜]?\s*[>＞]|tool Calls|invoke name=|parameter name=|<\/\s*[|｜]?DSML[|｜]?\s*>)/i

function getDesignToolLabel(name: string): string {
  return getToolLabel(name, { showToolName: false })
}

function basename(path: string): string {
  const normalized = path.replace(/\\/g, "/")
  return normalized.split("/").filter(Boolean).pop() || path
}

function getDesignToolParam(args?: Record<string, unknown>): string {
  if (!args) return ""
  const raw =
    args.path ??
    args.file_path ??
    args.command ??
    args.pattern ??
    args.query ??
    args.name ??
    args.url ??
    ""
  if (typeof raw !== "string") return ""
  const value = raw.includes("/") || raw.includes("\\") ? basename(raw) : raw
  return value.length > 54 ? `${value.slice(0, 51)}...` : value
}

function stringifyForPanel(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function getToolPreviewPath(call: DesignExecutionEvent): string | null {
  if (call.name !== "read_file" && call.name !== "write_file" && call.name !== "edit_file") return null
  const path = call.args?.file_path ?? call.args?.path
  return typeof path === "string" && path.trim() ? path : null
}

function hasUsefulArgs(args?: Record<string, unknown>): boolean {
  return Boolean(args && Object.keys(args).length > 0)
}

function isDesignToolErrorContent(content?: string): boolean {
  const text = (content ?? "").trim()
  return DESIGN_TOOL_ERROR_CONTENT_RE.test(text)
}

function getToolProgressText(
  call: DesignExecutionEvent,
  status: "running" | "success" | "error",
  param: string
): string {
  const target = param ? ` ${param}` : ""
  const label = getDesignToolLabel(call.name || "tool")

  if (status === "running") {
    if (call.name === "read_file") return `正在读取${target}...`
    if (call.name === "write_file") return `正在写入${target}...`
    if (call.name === "edit_file") return `正在修改${target}...`
    return `正在执行${target ? ` ${label}: ${param}` : ` ${label}`}...`
  }

  if (status === "error") {
    if (call.name === "read_file") return `读取${target}失败，正在等待模型处理...`
    if (call.name === "write_file") return `写入${target}失败，正在等待模型处理...`
    if (call.name === "edit_file") return `修改${target}失败，正在等待模型处理...`
    return `${label}执行失败，正在等待模型处理...`
  }

  if (call.name === "read_file") return `已读取${target}`
  if (call.name === "write_file") return `已写入${target}，正在整理生成结果...`
  if (call.name === "edit_file") return `已修改${target}，正在整理生成结果...`
  if (call.name === "glob" || call.name === "grep" || call.name === "list_files") {
    return `已获取${target || "检索结果"}，正在继续分析...`
  }
  return `${label}已完成，正在继续处理...`
}

function sanitizeProgressText(content: string): string {
  const text = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()
  if (!text) return ""
  if (DESIGN_TOOL_MARKUP_TEXT_RE.test(text)) return ""
  if (/^(?:读取文件|写入文件|修改文件|编辑文件):/i.test(text)) return ""
  if (/^OK$/i.test(text)) return ""
  if (/<!doctype|<html|<head|<body|<style|<script/i.test(text)) {
    return "正在生成 HTML 设计稿..."
  }
  if (text === "正在生成 HTML 设计稿...") return text
  if (text.length > 360) return `${text.slice(0, 360)}...`
  return text
}

function getEventKey(event: DesignExecutionEvent, index: number): string {
  if (event.kind === "assistant_text") {
    return `${event.id || "assistant-text"}:${event.timestamp}:${index}`
  }
  return event.toolCallId || event.id || `${event.kind}:${event.name ?? "event"}:${event.timestamp}:${index}`
}

function getVisibleTimelineEvents(events: DesignExecutionEvent[], pages = 1): {
  visibleEvents: DesignExecutionEvent[]
  hiddenEventCount: number
} {
  const toolCalls = events.filter((event) => event.kind === "tool_call")
  const keepAllTools = toolCalls.length <= MAX_VISIBLE_TOOL_CALLS * pages
  const visibleToolIds = new Set(
    keepAllTools
      ? toolCalls.map((event) => event.toolCallId || event.id).filter(Boolean)
      : toolCalls
          .slice(-MAX_VISIBLE_TOOL_CALLS * pages)
          .map((event) => event.toolCallId || event.id)
          .filter(Boolean)
  )
  let assistantTextCount = 0
  const reversedVisible: DesignExecutionEvent[] = []

  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]
    if (event.kind === "tool_call") {
      const id = event.toolCallId || event.id
      if (keepAllTools || !id || visibleToolIds.has(id)) {
        reversedVisible.push(event)
      }
      continue
    }

    if (event.kind === "validation") {
      reversedVisible.push(event)
      continue
    }

    if (event.kind === "assistant_text" && assistantTextCount < MAX_VISIBLE_ASSISTANT_TEXT_EVENTS * pages) {
      assistantTextCount += 1
      reversedVisible.push(event)
    }
  }

  const visibleEvents = reversedVisible.reverse()
  return {
    visibleEvents,
    hiddenEventCount: events.length - visibleEvents.length,
  }
}

function DesignExecutionPanel({
  events,
  isStreaming,
}: {
  events?: DesignExecutionEvent[]
  isStreaming?: boolean
}) {
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [historyPages, setHistoryPages] = useState(1)
  if (!events || events.length === 0) return null

  const selectedSkills = [...events.reduce((latest, event) => {
    if (event.kind === "used_skill" && event.name) latest.set(event.name, event)
    return latest
  }, new Map<string, DesignExecutionEvent>()).values()]
  const resultsByToolCallId = new Map<string, DesignExecutionEvent>()
  for (const event of events) {
    if (event.kind === "tool_result" && event.toolCallId) {
      resultsByToolCallId.set(event.toolCallId, event)
    }
  }

  const seenToolCallIds = new Set<string>()
  const timelineEvents: DesignExecutionEvent[] = []
  for (const event of events) {
    if (event.kind === "tool_call") {
      const id = event.toolCallId || event.id
      if (id) seenToolCallIds.add(id)
      timelineEvents.push(event)
      continue
    }
    if (event.kind === "assistant_text") {
      timelineEvents.push(event)
      continue
    }
    if (event.kind === "validation") {
      timelineEvents.push(event)
      continue
    }
    if (event.kind === "tool_result" && event.toolCallId && !seenToolCallIds.has(event.toolCallId)) {
      seenToolCallIds.add(event.toolCallId)
      timelineEvents.push({
        kind: "tool_call",
        id: event.toolCallId,
        toolCallId: event.toolCallId,
        name: event.name || "tool",
        status: event.status,
        isError: event.isError,
        timestamp: event.timestamp,
      })
    }
  }

  const calls = timelineEvents.filter((event) => event.kind === "tool_call")
  if (selectedSkills.length === 0 && timelineEvents.length === 0) return null

  const { visibleEvents, hiddenEventCount } = getVisibleTimelineEvents(timelineEvents, historyPages)
  const hasRunningWork = timelineEvents.some((event) => {
    if (event.kind === "validation") return event.status === "running"
    if (event.kind !== "tool_call") return false
    const result = event.toolCallId ? resultsByToolCallId.get(event.toolCallId) : undefined
    const hasToolErrorContent = isDesignToolErrorContent(result?.content ?? event.content)
    if (result?.isError || event.isError || hasToolErrorContent || event.status === "error") return false
    return !result && event.status !== "success"
  })

  const toggleExpanded = (id: string) => {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  return (
    <div style={{ marginTop: 8, maxWidth: "92%" }}>
      {selectedSkills.length > 0 && (
        <div style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: 6,
          marginBottom: calls.length > 0 ? 7 : 0,
        }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: "var(--muted-foreground)" }}>技能</span>
          {selectedSkills.map((skill) => {
            const stateLabel = skill.skillState === "selected"
              ? "已选择"
              : skill.skillState === "validated"
                ? "已验证"
                : skill.skillState === "loaded"
                  ? "已加载"
                  : skill.skillState === "used"
                    ? "已执行"
                    : skill.status === "error"
                      ? "失败"
                      : "处理中"
            const stateColor = skill.skillState === "error" || skill.status === "error"
              ? "var(--status-critical)"
              : skill.skillState === "used"
                ? "var(--status-nominal)"
                : "var(--status-info)"
            return (
              <span key={skill.name} style={{
                padding: "3px 8px",
                borderRadius: 999,
                background: "var(--background)",
                color: "var(--foreground)",
                border: `1px solid ${stateColor}`,
                fontSize: 11,
                fontWeight: 700,
              }}>
                {skill.name} {stateLabel}
              </span>
            )
          })}
        </div>
      )}

      {timelineEvents.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {hiddenEventCount > 0 && (
            <button type="button" onClick={() => setHistoryPages((pages) => pages + 1)} style={{
              border: "none", cursor: "pointer",
              padding: "5px 10px",
              borderRadius: 8,
              background: "var(--background-interactive)",
              color: "var(--muted-foreground)",
              fontSize: 11,
              fontWeight: 600,
              textAlign: "center",
            }}>
              展开更早的执行记录（还有 {hiddenEventCount} 步）
            </button>
          )}

          {visibleEvents.map((event, index) => {
            if (event.kind === "validation") {
              const status = event.status === "error" || event.isError
                ? "error"
                : event.status === "success"
                  ? "success"
                  : "running"
              return (
                <div key={getEventKey(event, index)} style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: 8,
                  padding: "7px 10px",
                  borderRadius: 8,
                  border: `1px solid ${
                    status === "error" ? "var(--status-critical)" : status === "success" ? "var(--status-nominal)" : "var(--status-warning)"
                  }`,
                  background: "var(--background)",
                  color: "var(--foreground)",
                  fontSize: 12,
                  lineHeight: 1.5,
                }}>
                  <span style={{ flexShrink: 0, fontWeight: 800 }}>
                    {status === "error" ? "!" : status === "success" ? "✓" : "..."}
                  </span>
                  <span style={{ whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                    {event.content || (status === "running" ? "正在验证生成结果..." : "验证完成")}
                  </span>
                </div>
              )
            }

            if (event.kind === "assistant_text") {
              const text = sanitizeProgressText(event.content ?? "")
              if (!text) return null
              return (
                <div key={getEventKey(event, index)} style={{
                  padding: "6px 2px 7px 24px",
                  color: "var(--muted-foreground)",
                  fontSize: 13,
                  lineHeight: 1.6,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}>
                  {text}
                </div>
              )
            }

            const call = event
            const key = call.toolCallId || call.id || `${call.name}-${call.timestamp}`
            const result = call.toolCallId ? resultsByToolCallId.get(call.toolCallId) : undefined
            const hasToolErrorContent = isDesignToolErrorContent(result?.content ?? call.content)
            const status = result?.isError || call.isError || hasToolErrorContent || call.status === "error"
              ? "error"
              : result || call.status === "success"
                ? "success"
                : "running"
            const isOpen = expanded.has(key)
            const param = getDesignToolParam(call.args)
            const previewPath = getToolPreviewPath(call)
            const progressText = getToolProgressText(call, status, param)
            const detailText = !isOpen ? "" : result?.content
              ? stringifyForPanel(result.content).slice(0, 1800)
              : hasUsefulArgs(call.args)
                ? stringifyForPanel(call.args)
                : "等待工具参数..."

            return (
              <div key={key} style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                <div style={{
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  background: "var(--background-elevated)",
                  overflow: "hidden",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                }}>
                  <button
                    type="button"
                    onClick={() => toggleExpanded(key)}
                    style={{
                      width: "100%",
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "8px 10px",
                      border: "none",
                      background: "transparent",
                      cursor: "pointer",
                      fontFamily: "inherit",
                      textAlign: "left",
                    }}
                  >
                    {isOpen ? (
                      <ChevronDown size={15} color="var(--muted-foreground)" style={{ flexShrink: 0 }} />
                    ) : (
                      <ChevronRight size={15} color="var(--muted-foreground)" style={{ flexShrink: 0 }} />
                    )}
                    <Wrench size={15} color="var(--status-info)" style={{ flexShrink: 0 }} />
                    <span style={{
                      minWidth: 0,
                      flex: 1,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      fontSize: 13,
                      fontWeight: 650,
                      color: "var(--foreground)",
                    }}>
                      {getDesignToolLabel(call.name || "tool")}{param ? `: ${param}` : ""}
                    </span>
                    {previewPath && status === "success" && (
                      <span
                        title={previewPath}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          width: 26,
                          height: 24,
                          borderRadius: 7,
                          border: "1px solid var(--border)",
                          background: "var(--background-secondary)",
                          flexShrink: 0,
                        }}
                      >
                        <Eye size={13} color="var(--muted-foreground)" />
                      </span>
                    )}
                    <span style={{
                      padding: "2px 8px",
                      borderRadius: 6,
                      fontSize: 11,
                      fontWeight: 800,
                      letterSpacing: 0,
                      color: "var(--foreground)",
                      background: "var(--background)",
                      border: `1px solid ${status === "success" ? "var(--status-nominal)" : status === "error" ? "var(--status-critical)" : "var(--status-warning)"}`,
                      flexShrink: 0,
                    }}>
                      {status === "success" ? "OK" : status === "error" ? "ERROR" : isStreaming ? "RUNNING" : "WAITING"}
                    </span>
                  </button>

                  {isOpen && (
                    <div style={{ borderTop: "1px solid var(--border)", padding: "8px 10px", background: "var(--background-secondary)" }}>
                      <pre style={{
                        margin: 0,
                        maxHeight: 180,
                        overflow: "auto",
                        fontSize: 11,
                        lineHeight: 1.5,
                        color: "var(--muted-foreground)",
                        whiteSpace: "pre-wrap",
                        wordBreak: "break-word",
                        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
                      }}>
                        {detailText}
                      </pre>
                    </div>
                  )}
                </div>
                <div style={{
                  padding: "0 2px 1px 24px",
                  color: "var(--muted-foreground)",
                  fontSize: 13,
                  lineHeight: 1.6,
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }}>
                  {progressText}
                </div>
              </div>
            )
          })}
          {isStreaming && !hasRunningWork && (
            <div style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              padding: "7px 10px",
              borderRadius: 8,
              border: "1px solid var(--status-warning)",
              background: "var(--background)",
              color: "var(--foreground)",
              fontSize: 12,
              lineHeight: 1.5,
            }}>
              <span style={{
                width: 12,
                height: 12,
                borderRadius: "50%",
                border: "2px solid var(--status-warning)",
                borderTopColor: "transparent",
                flexShrink: 0,
                animation: "spin 0.8s linear infinite",
              }} />
              <span>正在生成文件内容...</span>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

export const MessageBubble = memo(function MessageBubble({
  message,
  hasLiveOutput = false,
  sessionId
}: { message: Message; hasLiveOutput?: boolean; sessionId?: string }) {
  const isUser = message.role === "user"
  const isQPrompt = message.role === "questions-prompt"
  const hasAssistantExecutionEvents = !isUser && Boolean(message.executionEvents?.length)
  const [authorizedImageUrls, setAuthorizedImageUrls] = useState<string[]>([])
  const imageIds = message.imageAttachmentIds ?? []
  useEffect(() => {
    let cancelled = false
    if (!sessionId || !imageIds.length || !window.api.design.readAttachmentImage) {
      void Promise.resolve().then(() => {
        if (!cancelled) setAuthorizedImageUrls([])
      })
      return () => { cancelled = true }
    }
    void Promise.all(imageIds.map(async id => {
      try {
        const image = await window.api.design.readAttachmentImage(sessionId, id)
        return `data:${image.mimeType};base64,${image.base64}`
      } catch {
        return null
      }
    })).then(urls => {
      if (!cancelled) setAuthorizedImageUrls(urls.filter((url): url is string => Boolean(url)))
    })
    return () => { cancelled = true }
  }, [sessionId, imageIds.join("|")])
  const fallbackContent = message.isStreaming && !hasLiveOutput
    ? <span style={{ opacity: 0.4 }}>{message.isIteration ? "正在更新设计..." : "正在生成..."}</span>
    : ""
  const shouldRenderBubble =
    isUser ||
    Boolean(message.content) ||
    Boolean(message.modelRetry) ||
    Boolean(!hasAssistantExecutionEvents && fallbackContent)

  if (isQPrompt) {
    return (
      <div style={{ margin: "6px 0 10px" }}>
        <DesignReasoning id={`design-message:${message.id}`} reasoning={message.reasoning} />
        {message.questionRound ? (
          <QuestionRoundSummary round={message.questionRound} />
        ) : (
          <div style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "8px 14px", background: "color-mix(in srgb, var(--primary) 8%, transparent)", border: "1px solid color-mix(in srgb, var(--primary) 25%, transparent)", borderRadius: 20, fontSize: 13, color: "var(--primary)", fontWeight: 500 }}>
            <span style={{ width: 7, height: 7, borderRadius: "50%", background: "var(--primary)", flexShrink: 0 }} />
            {message.content}
          </div>
        )}
      </div>
    )
  }

  return (
    <div style={{ marginBottom: 10 }}>
      {!isUser && !(message.isStreaming && hasLiveOutput) && <DesignReasoning
        id={`design-message:${message.id}`} reasoning={message.reasoning}
        isStreaming={message.isStreaming} hasAnswer={Boolean(message.content || message.executionEvents?.length)}
      />}
      {isUser && (authorizedImageUrls.length || message.imageUrls?.length || message.imageUrl) && (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, flexWrap: "wrap", marginBottom: 4 }}>
          {(authorizedImageUrls.length ? authorizedImageUrls : message.imageUrls?.length ? message.imageUrls : [message.imageUrl!]).map((url, index) => (
            <img
              key={`${url.slice(0, 32)}:${index}`}
              src={url}
              style={{ maxHeight: 120, maxWidth: "32%", borderRadius: 10, objectFit: "cover", border: "1px solid var(--border)" }}
              alt={`附件图片 ${index + 1}`}
            />
          ))}
        </div>
      )}
      {!isUser && <DesignExecutionPanel events={message.executionEvents} isStreaming={message.isStreaming && !hasLiveOutput} />}
      {shouldRenderBubble && (
        <div style={{ display: "flex", justifyContent: isUser ? "flex-end" : "flex-start" }}>
          <div style={{ maxWidth: "85%", padding: "9px 13px", borderRadius: isUser ? "16px 16px 4px 16px" : "16px 16px 16px 4px", background: isUser ? "color-mix(in srgb, var(--primary) 10%, var(--background-elevated))" : "var(--background-secondary)", color: "var(--foreground)", fontSize: 13, lineHeight: 1.6, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
          {isUser && message.attachments && message.attachments.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: message.content ? 8 : 0 }}>
              {message.attachments.map((att, i) => (
                <div key={i} style={{
                  display: "inline-flex", alignItems: "center", gap: 5,
                  padding: "3px 9px", borderRadius: 7,
                  background: "color-mix(in srgb, var(--primary) 10%, var(--background-elevated))", border: "1px solid var(--border)",
                  fontSize: 11, color: "var(--foreground)", fontWeight: 500,
                  maxWidth: 220, overflow: "hidden",
                }}>
                  <span style={{ flexShrink: 0 }}>{att.kind === "code" ? "🗂️" : att.kind === "link" ? "🌐" : att.kind === "image" ? "🖼️" : "📎"}</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {att.filename.length > 28 ? att.filename.slice(0, 25) + "..." + att.filename.slice(att.filename.lastIndexOf(".")) : att.filename}
                  </span>
                  {att.meta && (
                    <span style={{ flexShrink: 0, opacity: 0.65, fontSize: 10 }}>{att.meta}</span>
                  )}
                </div>
              ))}
            </div>
          )}
          {!isUser && message.modelRetry && (
            <ModelRetryProgress retry={message.modelRetry} surface="design" />
          )}
          {message.content || fallbackContent}
          </div>
        </div>
      )}
      {isUser && message.skillName && (
        <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 5 }}>
          <span style={{
            display: "inline-flex", alignItems: "center", gap: 4,
            padding: "2px 9px", borderRadius: 999,
            background: "var(--background)", border: "1px solid color-mix(in srgb, var(--status-info) 35%, var(--border))",
            color: "var(--foreground)", fontSize: 11, fontWeight: 600,
          }}>
            <span style={{ fontSize: 12 }}>⚡</span>
            {message.skillName}
          </span>
        </div>
      )}
      {message.questionRound && <QuestionRoundSummary round={message.questionRound} />}
      {isUser && !message.questionRound && message.tags && message.tags.length > 0 && (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 4, flexWrap: "wrap", marginTop: 6 }}>
          {message.tags.map((tag, i) => (
            <span key={i} style={{ padding: "2px 10px", background: "color-mix(in srgb, var(--primary) 10%, transparent)", color: "var(--primary)", borderRadius: 999, fontSize: 11, fontWeight: 500, border: "1px solid color-mix(in srgb, var(--primary) 20%, transparent)" }}>
              {tag}
            </span>
          ))}
        </div>
      )}
    </div>
  )
})
