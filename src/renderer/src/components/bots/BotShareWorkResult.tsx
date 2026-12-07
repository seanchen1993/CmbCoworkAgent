import { useState } from "react"
import { ArrowUpRight } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation, BotGroupDeliveryState } from "../../../../shared/bots/im-channel"
import type { BotWorkSummary } from "../../../../shared/bots/work"

const deliveryLabels: Record<BotGroupDeliveryState, string> = {
  queued: "已加入发送队列，可在群对话查看送达状态。",
  accepted: "招乎已接收。",
  unknown: "未能确认送达，请查看原群。",
  failed: "有内容未能送达，可在群对话查看并重试。",
  blocked: "原群无法送达，结果已保存在 App。"
}

export function BotShareWorkResult({
  client,
  work,
  groups
}: {
  client: BotClient
  work: Pick<
    BotWorkSummary,
    | "id"
    | "botId"
    | "resultPublicationId"
    | "threadContext"
    | "source"
    | "spaceId"
    | "deletionPending"
    | "deletionCommitted"
    | "conversation"
  >
  groups: readonly BotImConversation[]
}) {
  const [packet, setPacket] = useState<{
    summary: string
    files: string[]
    groupScopeId?: string
  }>()
  const [target, setTarget] = useState<Pick<BotImConversation, "id" | "bindingVersion">>()
  const [files, setFiles] = useState<number[]>([])
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState("")
  const scope =
    packet?.groupScopeId ??
    work.threadContext?.groupScopeId ??
    (work.source?.personal ? undefined : work.source?.bindingId)
  const targets = groups.filter(
    (group) =>
      group.botId === work.botId &&
      group.state === "active" &&
      !group.spaceProjectId &&
      group.contextMode !== "reuse_bot_thread" &&
      (!scope || scope === (group.groupScopeId ?? group.id))
  )
  const message = work.resultPublicationId
  const api = client.im
  if (
    !message ||
    !api?.shareWorkResult ||
    !api.shareDetails ||
    !targets.length ||
    work.spaceId ||
    work.deletionPending ||
    work.deletionCommitted ||
    (work.conversation && work.conversation.state !== "bound")
  )
    return null
  const selectedGroup = targets.find(
    (group) => group.id === target?.id && group.bindingVersion === target.bindingVersion
  )
  const open = async () => {
    setBusy(true)
    setNotice("")
    try {
      const result = await api.shareDetails!(work.botId, work.id, message)
      const allowed = targets.filter(
        (group) => !result.groupScopeId || result.groupScopeId === (group.groupScopeId ?? group.id)
      )
      if (!allowed.length) {
        setNotice("原群已解除接入，结果已保存在 App。")
        return
      }
      setPacket(result)
      setFiles(result.files.map((_, i) => i))
      setTarget(allowed.length === 1 ? allowed[0] : undefined)
    } catch {
      setNotice("无法读取这份结果，请重新打开原任务。")
    } finally {
      setBusy(false)
    }
  }
  const send = async () => {
    if (!selectedGroup) return
    setBusy(true)
    try {
      const status = await api.shareWorkResult!(
        work.botId,
        work.id,
        message,
        selectedGroup.id,
        files,
        selectedGroup.bindingVersion
      )
      setNotice(deliveryLabels[status])
      setPacket(undefined)
    } catch {
      setNotice("发送未完成，请核对群连接后重试。")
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
            <button type="button" disabled={busy} onClick={() => setPacket(undefined)}>
              取消
            </button>
            <button type="button" disabled={busy || !selectedGroup} onClick={() => void send()}>
              {selectedGroup ? `发到「${selectedGroup.title}」` : "发送结果"}
            </button>
          </div>
        </>
      ) : (
        <button type="button" disabled={busy} onClick={() => void open()}>
          <ArrowUpRight size={14} /> 发到群
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}
