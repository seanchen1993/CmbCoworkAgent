import { useId, useState } from "react"
import { ChevronDown } from "lucide-react"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import { usesBotMainThread, type BotGroupContextSelection } from "../../../../shared/bots/im-channel"
import { BotGroupImportWorkPicker } from "./BotGroupImportWorkPicker"

export type GroupStartDraft = {
  start: "blank" | "import" | "current"
  includeHistory: boolean
  includeWorkspaceFiles: boolean
  /** Undefined uses the recent private runs. An explicit empty list means no tasks. */
  workIds?: string[]
}

export function groupStartDraft(selection?: BotGroupContextSelection): GroupStartDraft {
  if (!selection) return { start: "blank", includeHistory: true, includeWorkspaceFiles: true }
  const includeHistory = selection.mode === "copy_private_history"
  const workIds = "workIds" in selection ? selection.workIds : []
  const includeWorkspaceFiles = "includeWorkspaceFiles" in selection && !!selection.includeWorkspaceFiles
  return {
    start: selection.mode === "connect_current" ? "current" : includeHistory || selection.mode === "copy_tasks" || includeWorkspaceFiles ? "import" : "blank",
    includeHistory, workIds, includeWorkspaceFiles
  }
}

export function BotGroupChatStart({ bot, works, draft, workIds, summary, noRecentRuns, recentFailed, onRetry, onChange, disabled, legacyTaskRetry }: {
  bot: BotDefinition
  works: BotClient["works"]
  draft: GroupStartDraft
  workIds: string[]
  summary: string
  noRecentRuns: boolean
  recentFailed: boolean
  onRetry(): void
  onChange(next: GroupStartDraft): void
  disabled: boolean
  legacyTaskRetry: boolean
}) {
  const id = useId()
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const shared = usesBotMainThread(bot.threadContext?.mode)
  const wasShared = bot.threadContext?.privateHistoryAfter !== undefined
  const importing = draft.start === "import"
  return (
    <fieldset className="bot-im-connect-field bot-im-connect-group-chat" disabled={disabled}>
      <legend>群聊怎么开始？</legend>
      <div className="bot-im-start-choices">
        {(["blank", "import"] as const).map(start => (
          <div className="bot-im-start-row" key={start}>
            <label className="bot-im-start-choice">
              <input type="radio" name={id} value={start} checked={draft.start === start}
                aria-labelledby={id + start} aria-describedby={id + start + "-note"}
                onChange={() => onChange({ ...draft, start })} />
              <span>
                <strong id={id + start}>{start === "blank" ? "从空白开始" : "从私聊带入内容"}</strong>
                <span id={id + start + "-note"} aria-live={start === "import" ? "polite" : undefined}>{start === "blank"
                  ? "私聊里的聊天记录、任务和文件都不带入招乎群聊"
                  : importing && summary ? summary : "将私聊内容复制到群里，之后两边各自聊天。"}</span>
              </span>
            </label>
            {start === "import" && importing && <button type="button" className="bot-im-settings-toggle"
              aria-expanded={advancedOpen} aria-controls={id + "-advanced"} onClick={() => setAdvancedOpen(!advancedOpen)}>
              高级设置<ChevronDown size={14} aria-hidden="true" />
            </button>}
          </div>
        ))}
        {importing && <div className="bot-im-import-options" hidden={!advancedOpen && !recentFailed}>
          {recentFailed && <div role="alert" className="bot-im-recent-error">
            <span>未能读取最近任务。</span>
            <button type="button" onClick={onRetry}>重试</button>
            <button type="button" onClick={() => { onChange({ ...draft, workIds: [] }); setAdvancedOpen(true) }}>手动选择任务</button>
          </div>}
          <div id={id + "-advanced"} hidden={!advancedOpen} className="bot-im-import-settings">
            <label className="bot-im-workspace-option">
              <input type="checkbox" checked={draft.includeHistory && !shared} disabled={shared}
                aria-labelledby={id + "-history"} aria-describedby={id + "-history-note"}
                onChange={event => onChange({ ...draft, includeHistory: event.target.checked })} />
              <span>
                <strong id={id + "-history"}>私聊记录</strong>
                <span id={id + "-history-note"}>{shared ? "请先解除当前对话的群接入。" : wasShared
                  ? "只带入恢复私聊后的聊天记录。"
                  : "群里的 Bot 可以参考生成指令前的全部私聊记录。"}</span>
              </span>
            </label>
            <label className="bot-im-workspace-option">
              <input type="checkbox" checked={draft.includeWorkspaceFiles && !shared && !wasShared} disabled={shared || wasShared}
                aria-labelledby={id + "-files"} aria-describedby={id + "-file-note"}
                onChange={event => onChange({ ...draft, includeWorkspaceFiles: event.target.checked })} />
              <span>
                <strong id={id + "-files"}>私聊工作区文件</strong>
                <span id={id + "-file-note"}>{shared || wasShared
                  ? "这个工作区曾与旧群共用，可在新群里单独添加文件。"
                  : draft.includeHistory && !draft.includeWorkspaceFiles
                    ? "聊天记录只保留文字。群里要用到私聊工作区里的原文件，请勾选此项。"
                    : "将私聊 Bot 工作区里的报告等可见文件复制到群工作区。"}</span>
              </span>
            </label>
            {advancedOpen && works && <BotGroupImportWorkPicker works={works} bot={bot} selected={workIds} noRecentRuns={noRecentRuns}
              onSelect={workIds => onChange({ ...draft, workIds })}
              includePrivateWorkspace={draft.includeWorkspaceFiles && !shared && !wasShared} legacyTaskRetry={legacyTaskRetry} />}
          </div>
        </div>}
        <div className="bot-im-start-row">
          <label className="bot-im-start-choice">
            <input type="radio" name={id} value="current" checked={draft.start === "current"}
              disabled={shared} aria-labelledby={id + "-current"} aria-describedby={id + "-current-note"}
              onChange={() => onChange({ ...draft, start: "current" })} />
            <span>
              <strong id={id + "-current"}>将群接到当前 Bot 对话</strong>
              <span id={id + "-current-note"}>{shared ? `当前对话已接到「${bot.threadContext?.groupLabel || "招乎群"}」，解除后可换群。` :
                "在 App 发的新消息和 Bot 的回复都会发到这个群。Bot 可以参考之前的私聊和群聊记录，也能续办已有任务。"}
              </span>
              {draft.start === "current" && <span>接入成功后，原招乎私聊连接会解除。</span>}
            </span>
          </label>
        </div>
      </div>
    </fieldset>
  )
}
