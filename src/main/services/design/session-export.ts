import AdmZip from "adm-zip"
import { formatHookDateTime } from "../../../shared/hook-time"
import type { DesignGoalProjection } from "../../../shared/design-goal"
import type {
  DesignGroupMeta,
  DesignSessionSnapshot,
  Message
} from "../../../shared/managed-design-session"
import type { DesignExecutionEvent } from "../../../renderer/src/components/design/types"

export interface DesignExportAttachment {
  filename: string
  kind: string
  meta?: string
}

export interface DesignExportExecutionEvent {
  kind: DesignExecutionEvent["kind"]
  id?: string
  toolCallId?: string
  name?: string
  args?: string
  content?: string
  isError?: boolean
  status?: DesignExecutionEvent["status"]
  skillState?: string
  timestamp: number
  argsTruncated?: boolean
  contentTruncated?: boolean
}

export interface DesignExportMessage {
  id: string
  role: "user" | "assistant"
  designRole?: "questions-prompt"
  content: string
  reasoning?: string
  attachments: DesignExportAttachment[]
  imageAttachmentIds?: string[]
  tags?: string[]
  skillName?: string
  isIteration?: boolean
  errorCode?: string
  modelRetry?: Message["modelRetry"]
  questionRound?: Message["questionRound"]
  executionEvents?: DesignExportExecutionEvent[]
}

export interface DesignExportPayload {
  version: 1
  mode: "design"
  exportedAt: string
  thread: {
    threadId: string
    title: string
    createdAt: string
    updatedAt: string
    workspacePath: string | null
  }
  design: {
    kind?: string
    group?: {
      id: string
      title: string
      createdAt: string
      updatedAt: string
      sortOrder: number
      pinned: boolean
    } | null
    outputMode?: string
    sourceInfo?: { kind: string; label: string; detail?: string } | null
    artifactRevision?: number
    canvas?: { source: string; revision: number; previewRevision?: number } | null
    readOnlyTurns?: DesignSessionSnapshot["state"]["readOnlyTurns"]
    goal?: {
      state: DesignGoalProjection["state"]
      latestCheckpoint: DesignGoalProjection["latestCheckpoint"]
      events: DesignGoalProjection["events"]
    } | null
  }
  messages: DesignExportMessage[]
}

const TOOL_CALL_ARGS_LIMIT = 1200
const TOOL_RESULT_CONTENT_LIMIT = 4000

function truncateValue(value: string, limit: number): { value: string; truncated: boolean } {
  if (value.length <= limit) return { value, truncated: false }
  return { value: `${value.slice(0, limit)}\n...[truncated]`, truncated: true }
}

function stringifyToolArgs(args: unknown): string {
  if (args === undefined) return ""
  if (typeof args === "string") return args

  const seen = new WeakSet<object>()
  try {
    return JSON.stringify(
      args,
      (_key, value) => {
        if (typeof value === "bigint") return value.toString()
        if (typeof value === "function") return `[Function ${value.name || "anonymous"}]`
        if (typeof value === "symbol") return value.toString()
        if (value && typeof value === "object") {
          if (seen.has(value)) return "[Circular]"
          seen.add(value)
        }
        return value
      },
      2
    )
  } catch {
    return String(args)
  }
}

function formatDate(value: unknown, fallback: string): string {
  const formatted = formatHookDateTime(
    typeof value === "number" || typeof value === "string" ? value : fallback
  )
  return formatted ?? fallback
}

function cloneJson<T>(value: T): T {
  if (value === undefined || value === null) return value
  try {
    return JSON.parse(JSON.stringify(value)) as T
  } catch {
    return value
  }
}

function normalizeExecutionEvent(event: DesignExecutionEvent): DesignExportExecutionEvent {
  const result: DesignExportExecutionEvent = {
    kind: event.kind,
    timestamp: event.timestamp
  }
  if (event.id) result.id = event.id
  if (event.toolCallId) result.toolCallId = event.toolCallId
  if (event.name) result.name = event.name
  if (event.isError !== undefined) result.isError = event.isError
  if (event.status) result.status = event.status
  const skillState = (event as { skillState?: unknown }).skillState
  if (typeof skillState === "string" && skillState) result.skillState = skillState

  if (event.args !== undefined) {
    const args = truncateValue(stringifyToolArgs(event.args), TOOL_CALL_ARGS_LIMIT)
    result.args = args.value
    if (args.truncated) result.argsTruncated = true
  }
  if (event.content !== undefined) {
    const content = truncateValue(String(event.content), TOOL_RESULT_CONTENT_LIMIT)
    result.content = content.value
    if (content.truncated) result.contentTruncated = true
  }
  return result
}

function hasSemanticContent(message: DesignExportMessage): boolean {
  return Boolean(
    message.content.trim() ||
      message.reasoning?.trim() ||
      message.attachments.length ||
      message.imageAttachmentIds?.length ||
      message.executionEvents?.length ||
      message.questionRound ||
      message.tags?.length ||
      message.skillName ||
      message.errorCode ||
      message.modelRetry
  )
}

function normalizeMessage(message: Message, index: number): DesignExportMessage | null {
  const normalized: DesignExportMessage = {
    id: message.id?.trim() || `message-${index + 1}`,
    role: message.role === "user" ? "user" : "assistant",
    content: typeof message.content === "string" ? message.content : "",
    attachments: (message.attachments ?? []).flatMap((attachment) => {
      const filename = typeof attachment.filename === "string" ? attachment.filename.trim() : ""
      if (!filename) return []
      return [
        {
          filename,
          kind: attachment.kind,
          ...(attachment.meta ? { meta: attachment.meta } : {})
        }
      ]
    })
  }
  if (message.role === "questions-prompt") normalized.designRole = "questions-prompt"
  if (message.reasoning?.trim()) normalized.reasoning = message.reasoning
  if (message.imageAttachmentIds?.length)
    normalized.imageAttachmentIds = [...message.imageAttachmentIds]
  if (message.tags?.length) normalized.tags = [...message.tags]
  if (message.skillName) normalized.skillName = message.skillName
  if (message.isIteration !== undefined) normalized.isIteration = message.isIteration
  if (message.errorCode) normalized.errorCode = message.errorCode
  if (message.modelRetry) normalized.modelRetry = cloneJson(message.modelRetry)
  if (message.questionRound) normalized.questionRound = cloneJson(message.questionRound)
  if (message.executionEvents?.length)
    normalized.executionEvents = message.executionEvents.map(normalizeExecutionEvent)

  return hasSemanticContent(normalized) ? normalized : null
}

function compactGroup(group: DesignGroupMeta | null | undefined): DesignExportPayload["design"]["group"] {
  if (!group) return null
  return {
    id: group.id,
    title: group.title,
    createdAt: formatDate(group.createdAt, ""),
    updatedAt: formatDate(group.updatedAt, ""),
    sortOrder: group.sortOrder,
    pinned: group.pinned
  }
}

function compactGoal(goal: DesignGoalProjection | null | undefined): DesignExportPayload["design"]["goal"] {
  if (!goal) return null
  return {
    state: cloneJson(goal.state),
    latestCheckpoint: cloneJson(goal.latestCheckpoint),
    events: cloneJson(goal.events.slice(-20))
  }
}

export function buildDesignSessionExport(
  snapshot: DesignSessionSnapshot,
  options: {
    group?: DesignGroupMeta | null
    goal?: DesignGoalProjection | null
    exportedAt?: string
  } = {}
): DesignExportPayload {
  const exportedAt = options.exportedAt ?? formatHookDateTime(Date.now()) ?? ""
  const title = snapshot.meta.title?.trim() || snapshot.id
  return {
    version: 1,
    mode: "design",
    exportedAt,
    thread: {
      threadId: snapshot.id,
      title,
      createdAt: formatDate(snapshot.meta.createdAt, exportedAt),
      updatedAt: formatDate(snapshot.meta.updatedAt, exportedAt),
      workspacePath: snapshot.workspacePath ?? null
    },
    design: {
      kind: snapshot.meta.kind,
      group: compactGroup(options.group),
      outputMode: snapshot.state.outputMode,
      sourceInfo: snapshot.state.sourceInfo
        ? {
            kind: snapshot.state.sourceInfo.kind,
            label: snapshot.state.sourceInfo.label,
            ...(snapshot.state.sourceInfo.detail
              ? { detail: snapshot.state.sourceInfo.detail }
              : {})
          }
        : null,
      artifactRevision: snapshot.state.artifactRevision,
      canvas: snapshot.state.canvas
        ? {
            source: snapshot.state.canvas.source,
            revision: snapshot.state.canvas.revision,
            ...(snapshot.state.canvas.previewRevision !== undefined
              ? { previewRevision: snapshot.state.canvas.previewRevision }
              : {})
          }
        : null,
      readOnlyTurns: cloneJson(snapshot.state.readOnlyTurns ?? []),
      goal: compactGoal(options.goal)
    },
    messages: snapshot.state.messages.flatMap((message, index) => {
      const normalized = normalizeMessage(message, index)
      return normalized ? [normalized] : []
    })
  }
}

function escapeMarkdown(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/`/g, "\\`")
}

export function formatDesignSessionMarkdown(payload: DesignExportPayload): string {
  const lines = [
    `# ${escapeMarkdown(payload.thread.title)}`,
    "",
    `- Thread ID: \`${payload.thread.threadId}\``,
    `- Mode: Design`,
    `- Workspace: ${payload.thread.workspacePath ? escapeMarkdown(payload.thread.workspacePath) : "未关联工作区"}`,
    `- Created: ${payload.thread.createdAt}`,
    `- Updated: ${payload.thread.updatedAt}`,
    `- Exported: ${payload.exportedAt}`,
    ""
  ]

  for (const message of payload.messages) {
    const role = message.designRole === "questions-prompt"
      ? "Question Prompt"
      : message.role === "user"
        ? "User"
        : "Assistant"
    lines.push(`## ${role}`, "")
    if (message.skillName) lines.push(`- Skill: ${escapeMarkdown(message.skillName)}`, "")
    if (message.tags?.length) lines.push(`- Tags: ${message.tags.map(escapeMarkdown).join(", ")}`, "")
    if (message.attachments.length || message.imageAttachmentIds?.length) {
      for (const attachment of message.attachments) {
        lines.push(
          `- Attachment: ${escapeMarkdown(attachment.filename)} (${escapeMarkdown(attachment.kind)})`
        )
      }
      if (message.imageAttachmentIds?.length)
        lines.push(`- Image attachment IDs: ${message.imageAttachmentIds.map(escapeMarkdown).join(", ")}`)
      lines.push("")
    }
    if (message.reasoning) lines.push("### Reasoning", "", message.reasoning, "")
    if (message.content.trim()) lines.push(message.content.trim(), "")
    if (message.questionRound) {
      lines.push("### Question Round", "", "```json", JSON.stringify(message.questionRound, null, 2), "```", "")
    }
    if (message.executionEvents?.length) {
      lines.push("### Execution Events", "")
      for (const event of message.executionEvents) {
        const metadata = [
          event.name ? `name: \`${escapeMarkdown(event.name)}\`` : null,
          event.toolCallId ? `tool_call_id: \`${escapeMarkdown(event.toolCallId)}\`` : null,
          event.status ? `status: ${event.status}` : null,
          event.isError ? "error" : null,
          event.argsTruncated || event.contentTruncated ? "truncated" : null
        ].filter(Boolean)
        lines.push(`- ${event.kind}${metadata.length ? ` (${metadata.join(", ")})` : ""}`)
        if (event.args?.trim()) lines.push("", "```json", event.args, "```")
        if (event.content?.trim()) lines.push("", event.content.trim())
        lines.push("")
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`
}

export function writeDesignSessionZip(
  filePath: string,
  payload: DesignExportPayload,
  rawApiCall = ""
): void {
  const zip = new AdmZip()
  zip.addFile("session.md", Buffer.from(formatDesignSessionMarkdown(payload), "utf-8"))
  zip.addFile("session.json", Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf-8"))
  zip.addFile("raw_api_call.json", Buffer.from(rawApiCall ?? "", "utf-8"))
  zip.writeZip(filePath)
}
