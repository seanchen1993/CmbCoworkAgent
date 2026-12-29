import { useId, useState } from "react"
import { ArrowRight, RefreshCw } from "lucide-react"
import { configurablePublicationMode, publicationModeLabels } from "@/lib/bot-group-publication"
import type { BotDefinition } from "../../../../shared/bots/contracts"
import { usesBotMainThread, type BotImBinding, type BotImConversation, type BotChannelMode, type BotGroupPublicationMode } from "../../../../shared/bots/im-channel"

interface Props {
  group: BotImConversation
  bot: BotDefinition
  status: { connected: boolean; available: boolean } | null
  binding: BotImBinding | null | undefined
  busy: boolean
  refreshing: boolean
  waitingReceipt: boolean
  saveMode?(mode: BotGroupPublicationMode): Promise<void>
  onRefresh(): void
  onSettings?: () => void
  onPersonal?(): void
  onDisconnect(binding: BotImBinding): void
  onReconnect(): void
}

export function BotImGroupConnection({
  group, bot, status, binding, busy, refreshing, waitingReceipt, onRefresh, onSettings,
  onDisconnect, onReconnect, saveMode, onPersonal
}: Props) {
  const [confirmVersion, setConfirmVersion] = useState<number | null>(null)
  const mode = configurablePublicationMode(group, !!saveMode)
  const revoked = group.state === "revoked" || binding?.state === "revoked"
  const online = !revoked && group.connected && status?.available && binding?.state === "active"
  const wrongAccount = status?.available && binding === null
  const unverified = !status || (status.available && binding === undefined)
  const statusLabel = revoked ? "已解除接入" : online ? "已连接招乎" : unverified
    ? (refreshing ? "正在检查连接…" : "连接状态待确认") : "暂时离线"
  const needsSettings = status && (!status.available || wrongAccount)
  let message = "已有聊天和任务可以在 App 中查看。连接恢复后，就能继续在群里收发消息。"
  if (revoked) message = "已有聊天和任务保留在这里。重新接入原群后，可以接着聊。"
  if (online) message = "在招乎群里 @Bot，它会在本群回复。"
  if (unverified) message = refreshing ? "正在查看这个群的连接状态。" : "可以刷新后再查看本群连接。"
  if (waitingReceipt) message = "正在核对上次重新接入的指令。"
  if (wrongAccount) message = "当前招乎账号没有连接这个群。请切回原账号查看，本地记录仍可查看。"
  if (status?.connected && !status.available) message = "当前招乎服务尚未启用 Bot 接入。已有聊天和任务仍可查看。"
  const legacy = group.contextMode === "reuse_bot_thread"
  const botAvailable = !bot.archived && !bot.deleting
  if (!botAvailable && revoked && !needsSettings) message = "已有聊天和任务保留在这里。恢复 Bot 后，可以重新接入原群。"
  const main = usesBotMainThread(group.contextMode)
  const mainInUse = main && !!bot.threadContext?.groupScopeId
  if (revoked && main && !needsSettings && !waitingReceipt && botAvailable) {
    if (!mainInUse) message = "你可以在 App 继续私聊。接回本群后，Bot 回答时可以参考这段对话里的私聊和群聊记录。"
    else if (group.groupScopeId === bot.threadContext?.groupScopeId) message = "这个群已重新接入。打开 Bot 当前对话就能继续聊。"
    else message = "Bot 当前已接到其他群。解除那个群的接入后，就能接回本群。"
  }
  const canReconnect = revoked && !mainInUse && botAvailable && status?.available && binding?.state === "revoked" && !waitingReceipt
  const canDisconnect = !revoked && status?.available && binding?.state === "active"
  const confirming = canDisconnect && confirmVersion === binding.version

  return <section className="bot-im-group-connection" aria-label="本群连接状态">
    <div className="bot-im-group-connection-card">
      <div className="bot-im-group-connection-row">
        <div>
          <span>群内 Bot</span>
          <strong>{bot.name}</strong>
        </div>
        <button type="button" className="bot-im-connect-icon" aria-label="刷新本群连接" title="刷新本群连接"
          disabled={busy || refreshing} onClick={onRefresh}>
          <RefreshCw size={15} className={refreshing ? "animate-spin" : undefined} aria-hidden="true" />
        </button>
      </div>
      <div className="bot-im-group-connection-state" role="status">
        <span className="bot-im-connect-dot" data-online={Boolean(online)} />{statusLabel}
      </div>
    </div>
    <p>{message}</p>
    {onPersonal && !revoked && <div className="bot-im-group-connection-row bot-im-owner">
      <div className="min-w-0">
        <strong>招乎私聊</strong>
        <p>{group.ownerDm ? "已接入本群会话" : "私聊 Bot 也能继续本群会话"}</p>
      </div>
      <button className="bot-im-connect-button shrink-0" type="button" onClick={onPersonal}
        disabled={!online || !botAvailable || busy} aria-label={group.ownerDm ? "管理招乎私聊" : "接入招乎私聊"}>
        {group.ownerDm ? "管理" : "接入"}
      </button>
    </div>}
    {!revoked && mode &&
      <BotGroupSyncOptions group={group} mode={mode} busy={busy} saveMode={saveMode} />}
    {!revoked && !group.spaceProjectId && group.contextMode === "connect_current" && <p>
      群里可以接着当前对话聊。开启同步前的聊天记录不会补发。
      有人在群里提问时，Bot 可能提到你们在 App 聊过的事。
    </p>}
    {!revoked && legacy && <p>这个群仍与 App 主对话共享聊天记录。</p>}
    {needsSettings && onSettings && <button type="button" className="bot-im-connect-button bot-im-connect-primary"
      onClick={onSettings}>{wrongAccount || status.connected ? "查看招乎设置" : "去连接招乎"} <ArrowRight size={14} aria-hidden="true" /></button>}
    {canReconnect && <button type="button" className="bot-im-connect-button bot-im-connect-primary"
      disabled={busy} onClick={onReconnect}>{main ? "将当前 Bot 对话接回本群" : "重新接入本群"} <ArrowRight size={14} aria-hidden="true" /></button>}
    {canDisconnect && (confirming ? <div className="bot-im-group-disconnect">
      <p>{main ? "解除后，你可以在 App 接着私聊，再把这段对话接到原群或其他群。" : "解除后，Bot 将停止在本群收发消息。已有聊天和任务会保留。"}</p>
      <div><button type="button" className="bot-im-connect-button" disabled={busy} onClick={() => setConfirmVersion(null)}>取消</button>
        <button type="button" className="bot-im-connect-button bot-im-group-confirm" disabled={busy}
          onClick={() => onDisconnect(binding)}>确认解除</button></div>
    </div> : <button type="button" className="bot-im-connect-link bot-im-group-disconnect-link" disabled={busy}
      onClick={() => setConfirmVersion(binding.version)}>解除本群接入</button>)}
  </section>
}

export function BotGroupSyncOptions({ group, mode, busy, saveMode }:
  Pick<Props, "group" | "busy" | "saveMode"> & { mode: BotChannelMode }) {
  const mainChat = group.contextMode === "connect_current"
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const publicationId = useId()
  const changeMode = async (value: BotGroupPublicationMode) => {
    if (!saveMode || saving || mode === value) return
    setSaving(true)
    setSaveError("")
    try { await saveMode(value) }
    catch { setSaveError("设置未保存，请重试。") }
    finally { setSaving(false) }
  }
  return <fieldset className="bot-group-publication-options" disabled={saving || busy}>
      <legend>哪些内容同步到招乎群？</legend>
      {mode === "conversation_only" && <p className="bot-im-connect-hint" role="status">
        当前为「仅同步对话」，沿用旧设置。消息、附件和 Bot 回复会发群，普通任务进展不会自动发群。
      </p>}
      {([
        ["key_updates", group.spaceProjectId
          ? "同步允许发群的普通任务进展，包括受阻、待验收和完成。日常对话不自动发群。"
          : "群里交办的事，Bot 只报重点，比如有了结果、需要大家确认，或预计完成时间变了。"],
        ["sync_conversation", mainChat ? "除关键更新外，App 主对话里的新消息、附件和 Bot 回复都会发到本群，群成员可见。"
          : "除关键更新外，App 和接入本会话的招乎私聊消息、附件及 Bot 回复都会发到本群，群成员可见。"],
        ["manual", "你来决定哪些进展发到群里。群里交办的事，需要确认时 Bot 会来问，有了结果也会告诉大家。"]
      ] as const).map(([value, description]) => {
        const title = publicationModeLabels[value]
        const descriptionId = `${publicationId}-${value}`
        return <label key={value}>
          <input type="radio" name={`group-publication-${group.id}`} aria-label={title}
            aria-describedby={descriptionId} checked={mode === value} onChange={() => void changeMode(value)} />
          <span><strong>{title}</strong><small id={descriptionId}>{description}</small></span>
        </label>
      })}
      <p className="mt-2 text-xs leading-relaxed text-muted-foreground">委托 Bot @ 群成员时，对应的回复或提问会发到本群，所有群成员可见。</p>
      {saveError && <p role="alert">{saveError}</p>}
    </fieldset>
}
