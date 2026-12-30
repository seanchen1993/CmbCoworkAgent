import { memo, useState } from "react"
import ReactMarkdown from "react-markdown"
import remarkGfm from "remark-gfm"
import { ArrowUpRight, UsersRound, Search } from "lucide-react"
import { toast } from "sonner"
import { remarkBotAutolinks } from "@/lib/bot-autolink-remark"
import { botErrorMessage } from "@/lib/bot-error-message"
import type { BotClient } from "../../../../shared/bots/contracts"
import type { BotImConversation, BotGroupDeliveryState, BotGroupStageSource, BotStageShareDetails } from "../../../../shared/bots/im-channel"
import type { BotWorkSummary } from "../../../../shared/bots/work"

// Keep the preview read-only. Opening it should never fetch embedded images or local files.
const ShareMessagePreview = memo(function ShareMessagePreview({ text }: { text: string }) {
  return (
    <div className="bot-share-body streaming-markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkBotAutolinks]}
        components={{
          a: ({ href, children }) => href && /^https?:\/\//i.test(href)
            ? <a href={href} target="_blank" rel="noopener noreferrer">{children}</a>
            : <span>{children}</span>,
          img: ({ alt }) => <span>{alt || "图片"}</span>,
          table: ({ children }) => <div className="streaming-markdown-table-wrap"><table>{children}</table></div>
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  )
})

function deliveryNotice(status: BotGroupDeliveryState, group: string): string {
  switch (status) {
    case "queued": return `已加入「${group}」的发送队列`
    case "accepted": return `招乎已接收发往「${group}」的消息`
    case "unknown": return `送达状态未知，请到「${group}」确认是否收到。`
    case "failed": return `有内容发送失败，请到「${group}」查看详情。`
    case "blocked": return `「${group}」暂时无法接收，内容已保存在 App。`
  }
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
  const workResult = stage?.details.workResult
  const [packet, setPacket] = useState<{
    summary: string
    files: string[]
    groupScopeId?: string
    replyBinding?: { id: string; version: number }
  } | undefined>(stage ? { ...stage.details, files: workResult?.files ?? [] } : undefined)
  const [query, setQuery] = useState("")
  const [files, setFiles] = useState<number[]>(() => workResult?.files.map((_, i) => i) ?? [])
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
  const matches = targets.filter(group => group.title.toLowerCase().includes(query.trim().toLowerCase()))
  const message = workResult?.messageId ?? work?.resultPublicationId
  const workId = workResult?.workId ?? work?.id
  const api = client.im
  if (
    !api || (!stage && (!message || !api.shareWorkResult || !api.shareDetails)) ||
    work?.spaceId || work?.deletionPending || work?.deletionCommitted ||
    (work?.conversation && work.conversation.state !== "bound")
  )
    return null
  if (!targets.length) {
    if (stage || (scope && (packet || groups.some(group => scope === (group.groupScopeId ?? group.id)))))
      return <p className="bot-share-work-result" role="status">原群连接已变化，这份结果保留在 App 中。</p>
    return null
  }
  const selectedGroup = matches.find(
    (group) => group.id === target?.id && group.bindingVersion === target.bindingVersion
  )
  const open = async () => {
    if (!work || !message) return
    setBusy(true)
    setQuery("")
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
    setNotice("")
    try {
      let status: BotGroupDeliveryState
      if (stage && !selectedGroup.bindingVersion) throw new Error("请刷新目标群的连接后再发送。")
      if (stage && !workResult) {
        if (!api.shareStage) throw new Error("当前版本无法分享这条回复。")
        status = await api.shareStage(stage.botId, stage.source, selectedGroup.id,
          selectedGroup.bindingVersion!, stage.details.fingerprint)
      } else {
        if (!api.shareWorkResult || !workId || !message) throw new Error("请重新打开任务结果。")
        status = await api.shareWorkResult(selectedGroup.botId, workId, message, selectedGroup.id, files, selectedGroup.bindingVersion)
      }
      const feedback = deliveryNotice(status, selectedGroup.title)
      if (stage) {
        onClose()
        if (status === "failed" || status === "blocked") toast.error(feedback)
        else if (status === "unknown") toast.warning(feedback)
        else toast(feedback)
      } else {
        setNotice(feedback)
        setPacket(undefined)
      }
    } catch (error) {
      setNotice(botErrorMessage(error, "发送未完成，请核对群连接。"))
      if (!stage) {
        setPacket(undefined)
        setTarget(undefined)
      }
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="bot-share-work-result" aria-label="分享任务结果">
      {packet ? (
        <>
          <div className="bot-share-scroll">
          <div className="bot-share-caption">接收群</div>
          {targets.length === 1 && selectedGroup
            ? <div className="bot-share-recipient"><UsersRound size={17} /><strong>{selectedGroup.title}</strong></div>
            : <div className="bot-share-picker">
                <label className="bot-share-search"><Search size={15} /><input type="search" aria-label="搜索群名称" placeholder="搜索群名称" value={query} onChange={e => setQuery(e.target.value)} /></label>
                <div className="bot-share-list" role="radiogroup" aria-label="选择接收群">
                  {matches.map(group =>
                    <label key={group.id}><input type="radio" checked={group.id === selectedGroup?.id} disabled={busy}
                      onChange={() => setTarget(group)} />{group.title}</label>)}
                  {!matches.length && <small>没有找到匹配的群</small>}
                </div>
              </div>}
          <div className="bot-share-caption">消息预览</div>
          <ShareMessagePreview text={packet.summary} />
          {packet.files.length > 0 && (
            <div className="bot-share-caption bot-share-files">
              <span>随附文件 · 已选 {files.length}/{packet.files.length}</span>
              {packet.files.length > 1 && <button type="button" disabled={busy}
                onClick={() => setFiles(files.length === packet.files.length ? [] : packet.files.map((_, i) => i))}>
                {files.length === packet.files.length ? "取消全选" : "全选"}
              </button>}
            </div>
          )}
          {packet.files.map((name, i) => (
            <label className="bot-share-file" key={i}>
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
              <span>{name}</span>
            </label>
          ))}
          </div>
          <div className="bot-share-actions">
            <button type="button" disabled={busy} onClick={onClose ?? (() => setPacket(undefined))}>
              取消
            </button>
            <button className="bot-share-submit" type="button" aria-label={selectedGroup ? `发送到「${selectedGroup.title}」` : "发送到群"} disabled={busy || !selectedGroup} onClick={() => void send()}>
              {busy ? "发送中…" : "发送到群"}
            </button>
          </div>
        </>
      ) : !stage && (
        <button type="button" disabled={busy} onClick={() => void open()}>
          <ArrowUpRight size={14} /> 发到群
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
    </section>
  )
}
