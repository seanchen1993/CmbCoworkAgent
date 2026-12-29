import { useEffect, useId, useState } from "react"
import type { BotGroupPublicationMode, BotImBinding, BotImClient, BotPersonalSync } from "../../../../shared/bots/im-channel"
import { publicationModeLabels } from "@/lib/bot-group-publication"
import { botErrorMessage } from "@/lib/bot-error-message"

export function BotPersonalSyncOptions({ binding, sync, busy }: {
  binding: Pick<BotImBinding, "botId" | "id" | "version">
  sync: NonNullable<BotImClient["personalSync"]>
  busy: boolean
}) {
  const { botId, id, version } = binding
  const name = useId()
  const [settings, setSettings] = useState<BotPersonalSync>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    let active = true
    sync(botId, id, version).then(result => {
      if (active) setSettings(result)
    }).catch(cause => {
      if (active) setError(botErrorMessage(cause, "无法读取同步方式，请重新打开招乎接入。"))
    })
    return () => { active = false }
  }, [botId, id, version, sync])
  const change = async (mode: BotGroupPublicationMode) => {
    setSaving(true)
    setError("")
    try {
      setSettings(await sync(botId, id, version, mode))
    } catch (cause) {
      setError(botErrorMessage(cause, "无法保存同步方式，请重试。"))
    } finally {
      setSaving(false)
    }
  }
  if (!settings) return <p className="bot-im-connect-hint" role="status">{error || "正在读取同步方式…"}</p>
  return (
    <fieldset className="bot-group-publication-options" disabled={busy || saving}>
      <legend>哪些内容同步到本人私聊？</legend>
      {settings.mode === "conversation_only" && <p className="bot-im-connect-hint" role="status">
        当前沿用「仅同步对话」，只同步 Bot 回复及随附文件。
      </p>}
      {([
        ["manual", "不自动同步 App 中的 Bot 回复和任务进展。"],
        ["key_updates", "同步任务的重要进展和成果。"],
        ["sync_conversation", "同步任务进展、Bot 回复和交付的文件。你在 App 发送的文字和附件不会转发到私聊。"]
      ] as const).map(([mode, hint]) => (
        <label key={mode}>
          <input type="radio" name={name} checked={settings.mode === mode}
            onChange={() => void change(mode)} />
          <span>{publicationModeLabels[mode]}<small>{hint}</small></span>
        </label>
      ))}
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </fieldset>
  )
}
