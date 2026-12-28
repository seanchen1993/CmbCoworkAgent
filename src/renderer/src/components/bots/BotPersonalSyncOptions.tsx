import { useEffect, useId, useState } from "react"
import type { BotImBinding, BotImClient, BotPersonalSync } from "../../../../shared/bots/im-channel"
import { applyBotSyncMode, botSyncPreset } from "../../../../shared/bots/channel-policy"
import { syncLabels } from "@/lib/bot-group-publication"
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
  const change = async (mode: BotPersonalSync["mode"]) => {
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
  const actual = botSyncPreset(applyBotSyncMode(settings.defaults, "dm", settings.mode))
  return (
    <fieldset className="bot-group-publication-options" disabled={busy || saving}>
      <legend>哪些内容同步到本人私聊？</legend>
      {([
        ["manual", "不自动同步 App 对话和任务进展。"],
        ["key_updates", "同步任务的重要进展和成果。"],
        ["sync_conversation", "同步任务进展，以及 App 主对话中的消息、回复和附件。"]
      ] as const).map(([mode, hint]) => (
        <label key={mode}>
          <input type="radio" name={name} checked={settings.mode === mode}
            onChange={() => void change(mode)} />
          <span>{syncLabels[mode]}<small>{hint}</small></span>
        </label>
      ))}
      <label>
        <input type="radio" name={name} checked={settings.mode === null} onChange={() => void change(null)} />
        <span>跟随「通过招乎接收」<small>当前为{syncLabels[botSyncPreset(settings.defaults)]}</small></span>
      </label>
      {settings.mode && actual !== settings.mode && (
        <p className="bot-im-connect-hint" role="status">受「通过招乎接收」设置限制，当前生效的是「{syncLabels[actual]}」。</p>
      )}
      {error && <p className="text-sm text-destructive" role="alert">{error}</p>}
    </fieldset>
  )
}
