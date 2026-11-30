import { useId, useState } from "react"
import { ChevronDown } from "lucide-react"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import type { BotGroupContextSelection } from "../../../../shared/bots/im-channel"
import { BotGroupImportWorkPicker } from "./BotGroupImportWorkPicker"

export type GroupStartDraft = {
  start: "blank" | "import"
  includeHistory: boolean
  workIds: string[]
  includeWorkspaceFiles: boolean
}

export function groupStartDraft(selection?: BotGroupContextSelection): GroupStartDraft {
  const includeHistory = selection?.mode === "copy_private_history"
  const workIds = selection && "workIds" in selection ? selection.workIds : []
  const includeWorkspaceFiles = !!(selection && "includeWorkspaceFiles" in selection && selection.includeWorkspaceFiles)
  return {
    start: includeHistory || selection?.mode === "copy_tasks" || includeWorkspaceFiles ? "import" : "blank",
    includeHistory, workIds, includeWorkspaceFiles
  }
}

export function BotGroupChatStart({ bot, works, draft, onChange, disabled, legacyTaskRetry }: {
  bot: BotDefinition
  works: BotClient["works"]
  draft: GroupStartDraft
  onChange(next: GroupStartDraft): void
  disabled: boolean
  legacyTaskRetry: boolean
}) {
  const id = useId()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const shared = bot.threadContext?.mode === "reuse_bot_thread"
  const wasShared = bot.threadContext?.privateHistoryAfter !== undefined
  return (
    <fieldset className="bot-im-connect-field bot-im-connect-group-chat" disabled={disabled}>
      <legend>群聊怎么开始？</legend>
      <div className="bot-im-start-choices">
        {(["blank", "import"] as const).map(start => (
          <label className="bot-im-start-choice" key={start}>
            <input type="radio" name={id} value={start} checked={draft.start === start}
              aria-labelledby={id + start} aria-describedby={id + start + "-note"}
              onChange={() => onChange({ ...draft, start })} />
            <span>
              <strong id={id + start}>{start === "blank" ? "从空白开始" : "从私聊带入内容"}</strong>
              <span id={id + start + "-note"}>{start === "blank"
                ? "私聊里的聊天记录、任务和文件都留在原处。"
                : "把选中的内容复制到群里，之后群聊和私聊各自继续。"}</span>
            </span>
          </label>
        ))}
        <div className="bot-im-import-options" hidden={draft.start !== "import"}>
          <label className="bot-im-workspace-option">
            <input type="checkbox" checked={draft.includeHistory} disabled={shared}
              aria-labelledby={id + "-history"} aria-describedby={id + "-history-note"}
              onChange={event => onChange({ ...draft, includeHistory: event.target.checked })} />
            <span>
              <strong id={id + "-history"}>带入之前的私聊记录</strong>
              <span id={id + "-history-note"}>{shared ? "请先将旧版共享群切换为独立群聊。" : wasShared
                ? "只复制与原群分开后的私聊记录，供 Bot 在群里回答时引用。"
                : "Bot 在群里回答时，可以引用生成指令前的私聊内容。"}</span>
            </span>
          </label>
          {works && <BotGroupImportWorkPicker works={works} bot={bot} selected={draft.workIds}
            onSelect={workIds => onChange({ ...draft, workIds })}
            includePrivateWorkspace={draft.includeWorkspaceFiles} legacyTaskRetry={legacyTaskRetry} />}
          <div className="bot-im-advanced">
            <button type="button" className="bot-im-copy-toggle" aria-expanded={advancedOpen}
              aria-controls={id + "-advanced"} onClick={() => setAdvancedOpen(!advancedOpen)}>
              <span>高级选项</span>
              <span>{draft.includeWorkspaceFiles && !advancedOpen && "已选私聊工作空间"}<ChevronDown size={14} aria-hidden="true" /></span>
            </button>
            <div id={id + "-advanced"} hidden={!advancedOpen}>
              <label className="bot-im-workspace-option">
                <input type="checkbox" checked={draft.includeWorkspaceFiles} disabled={shared || wasShared}
                  aria-labelledby={id + "-files"} aria-describedby={id + "-file-note"}
                  onChange={event => onChange({ ...draft, includeWorkspaceFiles: event.target.checked })} />
                <span>
                  <strong id={id + "-files"}>带入私聊工作空间</strong>
                  <span id={id + "-file-note"}>{shared || wasShared
                    ? "这个工作空间曾与旧群共用。你可以在新群里单独添加文件。"
                    : "复制私聊工作空间里的可见文件，供群里的 Bot 和任务使用。"}</span>
                </span>
              </label>
            </div>
          </div>
        </div>
      </div>
    </fieldset>
  )
}
