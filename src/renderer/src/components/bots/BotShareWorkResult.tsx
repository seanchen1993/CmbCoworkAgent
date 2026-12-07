import { useState } from "react"
import { ArrowUpRight } from "lucide-react"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation, BotGroupDeliveryState, BotGroupStageSource, BotStageShareDetails } from "../../../../shared/bots/im-channel"
import type { BotWorkSummary } from "../../../../shared/bots/work"

const deliveryLabels: Record<BotGroupDeliveryState, string> = {
  queued: "已加入发送队列，可在群对话查看送达状态。",
  accepted: "网关已接收。",
  unknown: "未能确认送达，请查看原群。",
  failed: "有内容发送失败，请在目标群对话查看详情。",
  blocked: "原群无法接收这份结果，结果已保存在 App。"
}

type ShareableWork = Pick<BotWorkSummary,
  "id" | "botId" | "resultPublicationId" | "threadContext" | "source" | "spaceId" |
  "deletionPending" | "deletionCommitted" | "conversation">
type ShareSource =
  | { work: ShareableWork; stage?: undefined; onClose?: undefined }
  | { work?: undefined; stage: { botId: string; source: BotGroupStageSource; details: BotStageShareDetails }; onClose(): void }

export function BotShareWorkResult({ client, work, stage, groups, onClose }: ShareSource & {
  client: BotClient
  groups: readonly BotImConversation[]
}) {
  const [packet, setPacket] = useState<{
    summary: string
    files: string[]
    groupScopeId?: string
    replyBinding?: { id: string; version: number }
  } | undefined>(stage ? { ...stage.details, files: [] } : undefined)
  const [files, setFiles] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const scope =
    packet?.groupScopeId ??
    work?.threadContext?.groupScopeId ??
    (work?.source?.personal ? undefined : work?.source?.bindingId)
  const targets = groups.filter(
    (group) =>
      group.botId === (stage?.botId ?? work?.botId) &&
      group.state === "active" &&
      !group.spaceProjectId &&
      group.contextMode !== "reuse_bot_thread" &&
      (!scope || scope === (group.groupScopeId ?? group.id)) &&
      (!packet?.replyBinding || (group.id === packet.replyBinding.id &&
        group.bindingVersion === packet.replyBinding.version))
  )
  const [target, setTarget] = useState<Pick<BotImConversation, "id" | "bindingVersion"> | undefined>(
    stage && targets.length === 1 ? targets[0] : undefined
  )
  const message = work?.resultPublicationId
  const api = client.im
  if (
    !api || (stage ? !api.shareStage : !message || !api.shareWorkResult || !api.shareDetails) ||
    work?.spaceId || work?.deletionPending || work?.deletionCommitted ||
    (work?.conversation && work.conversation.state !== "bound")
  )
    return null
  if (!targets.length) {
    return scope && (packet || groups.some(group => scope === (group.groupScopeId ?? group.id))) ? <p className="bot-share-work-result" role="status">原群连接已变化，这份结果保留在 App 中。</p> : null
  }
  const selectedGroup = targets.find(
    (group) => group.id === target?.id && group.bindingVersion === target.bindingVersion
  )
  const open = async () => {
    if (!work || !message) return
    setBusy(true)
    setNotice("")
    try {
      const result = await api.shareDetails!(work.botId, work.id, message)
      setPacket(result)
      const allowed = targets.filter(
        (group) => (!result.groupScopeId || result.groupScopeId === (group.groupScopeId ?? group.id)) &&
          (!result.replyBinding || (group.id === result.replyBinding.id && group.bindingVersion === result.replyBinding.version))
      )
      if (!allowed.length) {
        setTarget(undefined)
        return
      }
      setFiles(result.files.map((_, i) => i))
      setTarget(allowed.length === 1 ? allowed[0] : undefined)
    } catch (error) {
      setNotice(botErrorMessage(error, "无法读取这份结果，请重新打开原任务。"))
    } finally {
      setBusy(false)
    }
  }
  const send = async () => {
    if (!selectedGroup) return
    setBusy(true)
    try {
      let status: BotGroupDeliveryState
      if (stage) {
        if (!selectedGroup.bindingVersion) throw new Error("请刷新目标群的连接后再发送。")
        status = await api.shareStage!(stage.botId, stage.source, selectedGroup.id,
          selectedGroup.bindingVersion, stage.details.fingerprint)
      } else {
        if (!message) return
        status = await api.shareWorkResult!(work.botId, work.id, message, selectedGroup.id, files, selectedGroup.bindingVersion)
      }
      setNotice(deliveryLabels[status])
      setPacket(undefined)
    } catch (error) {
      setNotice(botErrorMessage(error, "发送未完成，请核对群连接。"))
      setPacket(undefined)
      setTarget(undefined)
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="bot-share-work-result" aria-label="分享任务结果">
      {packet ? (
        <>
          <label>
            发到群
            <select
              value={selectedGroup?.id ?? ""}
              onChange={(e) => setTarget(targets.find((group) => group.id === e.target.value))}
              disabled={busy}
            >
              <option value="" disabled>
                选择招乎群
              </option>
              {targets.map((group) => (
                <option key={group.id} value={group.id}>
                  {group.title}
                </option>
              ))}
            </select>
          </label>
          <p className="bot-share-body">{packet.summary}</p>
          {packet.files.map((name, i) => (
            <label key={i}>
              <input
                type="checkbox"
                checked={files.includes(i)}
                disabled={busy}
                onChange={(e) =>
                  setFiles((current) =>
                    e.target.checked ? [...current, i] : current.filter((index) => index !== i)
                  )
                }
              />
              {name}
            </label>
          ))}
          <div>
            <button type="button" disabled={busy} onClick={onClose ?? (() => setPacket(undefined))}>
              取消
            </button>
            <button type="button" disabled={busy || !selectedGroup} onClick={() => void send()}>
              {selectedGroup ? `发到「${selectedGroup.title}」` : "发送结果"}
            </button>
          </div>
        </>
      ) : stage ? (
        <button type="button" onClick={onClose}>关闭</button>
      ) : (
        <button type="button" disabled={busy} onClick={() => void open()}>
          <ArrowUpRight size={14} /> 发到群
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}
