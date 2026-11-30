import { parseBotFileDelivery, type BotDeliveredFile } from "../../shared/bots/file-delivery"

interface ResultPaths {
  path(value: string, key: string): string
  hasOldRoot(value: string): boolean
  interimDeliveryPath(filePath: string, attachmentPath: string | null): string
}

type Row = Record<string, unknown>

function record(value: unknown): Row {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Bot 工作记录格式异常")
  return value as Row
}

/** Runtime consumes these paths. The user request digest continues to bind the original
 * chooser spelling, including after a second volume change or task pruning. */
export function migrateBotSkillOrigin(value: unknown, relocate: (path: string) => string): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const origin = value as Row
  const named =
    origin.kind === "work" && origin.sourceContext
      ? record(origin.sourceContext).namedSkill
      : undefined
  const selected =
    origin.kind === "user" || origin.kind === "schedule" ? origin.explicitSkill : named
  if (!selected) return false
  const skill = record(selected)
  if (typeof skill.name !== "string" || typeof skill.path !== "string")
    throw new Error("Bot 技能选择格式异常")
  const next = relocate(skill.path)
  if (next !== skill.path) {
    if (origin.kind === "user") origin.requestSkillPath ??= skill.path
    skill.path = next
  }
  return true
}

/** Fields are selected by the table's writer. Command text, outputs, summaries, receipt
 * identifiers and quote text remain byte-for-byte identical as JSON string values. */
export function convertBotWorkResult(
  field: string,
  raw: string,
  refs: ResultPaths,
  convertFiles: (files: BotDeliveredFile[]) => BotDeliveredFile[]
): string | undefined {
  const moveFile = (value: unknown) => {
    const valid = parseBotFileDelivery(
      JSON.stringify({ kind: "bot-file-delivery", files: [value] })
    )
    if (!valid) throw new Error("Bot 工作记录中的交付文件无效")
    return convertFiles(valid)[0]
  }
  const attachments = (list: unknown) => {
    if (!Array.isArray(list)) throw new Error("Bot 工作交付引用格式异常")
    for (const item of list) {
      const row = record(item)
      row.file = moveFile(row.file)
    }
  }
  switch (field) {
    case "bot_commands.result_json":
      // Terminal output is a historical observation, including any path printed by the command.
      return raw
    case "bot_commands.continuation_result_json": {
      const command = record(JSON.parse(raw))
      if (typeof command.cwd === "string") command.cwd = refs.path(command.cwd, "cwd")
      return JSON.stringify(command)
    }
    case "bot_tasks.work_review_evidence_json": {
      const evidence = record(JSON.parse(raw))
      attachments(evidence.deliveries)
      if (Array.isArray(evidence.foregroundCommands)) {
        for (const entry of evidence.foregroundCommands) {
          const cmd = record(entry)
          if (typeof cmd.directory === "string") cmd.directory = refs.path(cmd.directory, "cwd")
        }
      }
      return JSON.stringify(evidence)
    }
    case "bot_work_items.work_review_json": {
      const review = record(JSON.parse(raw))
      if (Array.isArray(review.interimFiles)) {
        review.interimFiles = review.interimFiles.map((entry: string) => {
          const pair: unknown = JSON.parse(entry)
          if (
            !Array.isArray(pair) ||
            pair.length !== 2 ||
            typeof pair[0] !== "string" ||
            (pair[1] !== null && typeof pair[1] !== "string")
          )
            throw new Error("Bot 中期交付键无效")
          return JSON.stringify([
            refs.interimDeliveryPath(pair[0], pair[1]),
            pair[1] && refs.path(pair[1], "attachmentPath")
          ])
        })
      }
      return JSON.stringify(review)
    }
    case "bot_work_commands.receipt": {
      const value = JSON.parse(raw)
      if (
        !value ||
        typeof value.id !== "string" ||
        typeof value.executionTaskId !== "string" ||
        typeof value.workId !== "string" ||
        !Array.isArray(value.attachments)
      )
        return
      attachments(value.attachments)
      if (value.alternative) attachments(record(value.alternative).attachments)
      return JSON.stringify(value)
    }
    case "bot_tasks.origin_json":
    case "bot_exchange_archive.origin_json":
    case "bot_reply_outbox.origin_json": {
      const origin = record(JSON.parse(raw))
      if (origin.kind !== "bot") return
      if (Array.isArray(origin.replyFiles)) {
        const original = origin.replyFiles
        const moved = original.map(moveFile)
        if (origin.replyOutputBindings) {
          const bindings = record(origin.replyOutputBindings)
          for (const [label, old] of Object.entries(bindings)) {
            const i = original.findIndex((file) => record(file).filePath === old)
            if (i < 0) throw new Error("Bot 工作回执的声明与交付文件不一致")
            bindings[label] = moved[i].filePath
          }
        }
        origin.replyFiles = moved
      }
      // Declared outputs are part of the handoff contract. A managed absolute declaration
      // must not quietly change the authorization its original request granted.
      if (refs.hasOldRoot(JSON.stringify(origin.outputFiles ?? []))) return
      return JSON.stringify(origin)
    }
    default:
      return undefined
  }
}
