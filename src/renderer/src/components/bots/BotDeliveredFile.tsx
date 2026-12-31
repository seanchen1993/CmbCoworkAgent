import { botErrorMessage } from "@/lib/bot-error-message"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { Download, FileImage, FileSpreadsheet, FileText, Loader2, RotateCcw, Send } from "lucide-react"
import { BotImFileShare } from "./BotImFileShare"
import { BotFileAction, BotFileMenu } from "./BotFileMenu"
import { botFileSize, deliveryLabel } from "@/lib/bot-library-view"
import { imFileScope, type BotImConversation, type BotImFileScope } from "../../../../shared/bots/im-channel"
import { botFileLabel } from "../../../../shared/bots/file-delivery"
import { getFileType } from "@/lib/file-types"
import { toast } from "sonner"
import { beginOpenResourcePreviewIntent, emitOpenResourcePreview } from "@/lib/resource-preview-events"
import type { BotFileDeliveryStatus } from "../../../../shared/bots/mock-channel"
import type { BotDeliveredFile as DeliveredFile, BotDeliveredFileSource } from "../../../../shared/bots/file-delivery"
import type { BotClient } from "../../../../shared/bots/contracts"

/** No file reads during rendering. Preview and save reuse the existing scoped file boundary. */
export function BotDeliveredFile({
  client,
  botId,
  groupId,
  imConversationId,
  projectMainThreadId,
  workId,
  threadId,
  filePath,
  attachmentPath,
  label,
  size,
  delivery,
  groupStatus,
  onSend,
  source
}: {
  client: BotClient
  botId?: string
  groupId?: string
  imConversationId?: string
  projectMainThreadId?: string
  workId?: string
  threadId: string
  filePath: string
  attachmentPath?: string
  label?: ReactNode
  size?: number
  delivery?: BotFileDeliveryStatus
  groupStatus?: string
  onSend?(): void
  source?: BotDeliveredFileSource
}) {
  const name = filePath.split(/[\\/]/).pop() || filePath
  const Icon = getFileType(name).type === "image" ? FileImage :
    /\.(xlsx?|csv|tsv)$/i.test(name) ? FileSpreadsheet : FileText
  const openedPath = attachmentPath ?? filePath
  const [saving, setSaving] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const lock = useRef(false)
  const canRetry = !!botId && delivery?.state === "failed" && !!client.im?.retryFile
  const retry = async () => {
    if (!canRetry || retrying) return
    setRetrying(true)
    try {
      await client.im!.retryFile!(botId, delivery.id, imConversationId)
    } catch (error) {
      toast.error(botErrorMessage(error, "重试失败，请检查招乎连接"))
    } finally {
      setRetrying(false)
    }
  }
  const save = async () => {
    if (lock.current) return
    lock.current = true
    setSaving(true)
    try {
      if (source && client.exportDeliveredFile) await client.exportDeliveredFile(source)
      else if (imConversationId && botId && delivery && attachmentPath && client.im?.exportDeliveredFile)
        await client.im.exportDeliveredFile(botId, imConversationId, delivery.id, attachmentPath)
      else if (imConversationId && botId) {
        if (!client.im?.exportFile) throw new Error("当前主机不支持 IM 文件导出")
        await client.im.exportFile(botId, imConversationId, openedPath, workId, name)
      } else if (groupId) await client.exportGroupFile(groupId, openedPath, name)
      else if (botId) await client.exportFile(botId, openedPath, undefined, undefined, name,
        ...(projectMainThreadId === threadId ? [projectMainThreadId] : []))
    } catch (cause) {
      toast.error(botErrorMessage(cause, "文件保存失败，请重试"))
    } finally {
      lock.current = false
      setSaving(false)
    }
  }
  const open = async () => {
    const intentId = beginOpenResourcePreviewIntent(threadId)
    try {
      const authorized = source && client.authorizeDeliveredFile
        ? await client.authorizeDeliveredFile(source)
        : undefined
      const markdownBasePath = authorized
        ? authorized.markdownBasePath : attachmentPath ? filePath : undefined
      emitOpenResourcePreview({
        threadId,
        intentId,
        filePath: authorized?.filePath ?? openedPath,
        ...(attachmentPath ? { botDelivery: true } : {}),
        ...(markdownBasePath ? { markdownBasePath } : {}),
        ...(authorized ? {
          externalPreviewGrant: authorized.grant,
          externalPreviewGrantExpiresAt: authorized.expiresAt,
          botDeliverySource: source
        } : {}),
        workspacePathKind: "absolute"
      })
    } catch (error) {
      toast.error(botErrorMessage(error, "原交付附件已不可用"))
    }
  }
  return (
    <span className="bot-delivered-file" role="group" aria-label={`工作成果：${name}`}>
      <button
        type="button"
        className="bot-delivered-file-open"
        aria-label={`打开 ${name}`}
        title={filePath}
        onClick={() => void open()}
      >
        <Icon size={20} strokeWidth={1.6} aria-hidden="true" />
        <span className="bot-delivered-file-label">
          <span className="bot-delivered-file-name">{botFileLabel(name)}</span>
          <span className="bot-delivered-file-description">
            {size === undefined ? label : botFileSize(size)}
            {groupStatus && <span className="bot-im-file-state" data-state={delivery?.state}>
              {delivery ? deliveryLabel(delivery) : groupStatus}
            </span>}
          </span>
          {delivery && !groupStatus && (
            <span
              className="bot-file-delivery-status"
              data-state={delivery.state}
              title={delivery.reasonCode}
            >
              {deliveryLabel(delivery)}
            </span>
          )}
        </span>
      </button>
      {groupStatus ? (
        <BotFileMenu
          name={name}
          triggerClassName="bot-delivered-file-save"
          onSave={save}
          saveDisabled={saving}
        >
          {onSend && !delivery && (
            <BotFileAction onClick={onSend}>
              <Send size={14} />
              发送到群
            </BotFileAction>
          )}
          {canRetry && (
            <BotFileAction onClick={retry} disabled={retrying}>
              <RotateCcw size={14} />
              重试发送
            </BotFileAction>
          )}
        </BotFileMenu>
      ) : (
        <>
          {canRetry && (
            <button
              type="button"
              className="bot-delivered-file-save"
              aria-label={`重试发送 ${name}`}
              title="仅重试此文件"
              disabled={retrying}
              onClick={retry}
            >
              {retrying ? <Loader2 size={17} className="animate-spin" /> : <RotateCcw size={17} />}
            </button>
          )}
          <button
            type="button"
            className="bot-delivered-file-save"
            aria-label={`保存 ${name}`}
            title="保存到本机"
            disabled={saving}
            onClick={save}
          >
            {saving ? <Loader2 size={17} className="animate-spin" /> : <Download size={17} />}
          </button>
        </>
      )}
    </span>
  )
}

/** Fetch one bounded batch per visible tool receipt, coalescing host progress events. */
export function BotDeliveredFiles({
  files,
  callId,
  assistantMessageId,
  imGroup,
  groupMessageId,
  ...props
}: {
  client: BotClient
  botId?: string
  groupId?: string
  imConversationId?: string
  projectMainThreadId?: string
  threadId: string
  callId: string
  assistantMessageId?: string
  imGroup?: BotImConversation
  groupMessageId?: string
  files: DeliveredFile[]
}) {
  const root = useRef<HTMLDivElement>(null)
  const [statuses, setStatuses] = useState<BotFileDeliveryStatus[] | null>(null)
  const [failure, setFailure] = useState(false)
  const [sharing, setSharing] = useState<number>()
  const scoped = imGroup && props.client.im?.groupFileStatuses && imFileScope(imGroup)
  const request = scoped && JSON.stringify([scoped, files.flatMap(f => f.attachmentPath
    ? [{ filePath: f.filePath, attachmentPath: f.attachmentPath }] : [])])
  useEffect(() => {
    const botId = props.botId
    const im = props.client.im
    if (!botId || !im?.fileStatuses || props.groupId) return
    const batch: [BotImFileScope, {filePath: string; attachmentPath: string}[]] | undefined =
      request ? JSON.parse(request) : undefined
    setStatuses(null)
    setFailure(false)
    let alive = true,
      visible = typeof IntersectionObserver === "undefined",
      running = false,
      dirty = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const load = async () => {
      timer = undefined
      if (!alive || !visible) return
      if (running) {
        dirty = true
        return
      }
      running = true
      dirty = false
      try {
        const result = batch
          ? await im.groupFileStatuses!(batch[0], batch[1], callId)
          : await im.fileStatuses!(botId, props.threadId, callId)
        if (alive) { setStatuses(result); setFailure(false) }
      } catch {
        if (alive) setFailure(true)
      } finally {
        running = false
        if (dirty) refresh()
      }
    }
    const refresh = () => {
      if (alive && visible && !timer) timer = setTimeout(() => void load(), 250)
    }
    const observer =
      typeof IntersectionObserver === "undefined"
        ? null
        : new IntersectionObserver(
            ([entry]) => {
              visible = entry.isIntersecting
              if (visible) refresh()
            },
            { rootMargin: "100px" }
          )
    if (root.current) observer?.observe(root.current)
    refresh()
    const unsubscribe = props.client.subscribe(refresh)
    return () => {
      alive = false
      clearTimeout(timer)
      observer?.disconnect()
      unsubscribe()
    }
  }, [props.client, props.botId, props.threadId, props.groupId, callId, request])
  const selected = sharing === undefined ? undefined : files[sharing]
  const groupStatus = scoped ? failure ? "发送状态待核对" : statuses === null ? "正在核对…" : "仅在 App" : undefined
  return (
    <div className="bot-delivered-files" ref={root}>
      {files.map((file, fileIndex) => (props.botId || file.attachmentPath) && (
        <BotDeliveredFile
          key={file.filePath}
          {...props}
          filePath={file.filePath}
          attachmentPath={file.attachmentPath}
          size={file.size}
          source={assistantMessageId && file.attachmentPath
            ? { threadId: props.threadId, assistantMessageId, callId, fileIndex,
              ...(props.projectMainThreadId ? { projectMainThreadId: props.projectMainThreadId } : {}) } : undefined}
          groupStatus={groupStatus}
          onSend={scoped && groupMessageId && file.attachmentPath && statuses && !failure && props.client.im?.sendGroupFile
            ? () => setSharing(fileIndex) : undefined}
          delivery={statuses?.find(
            (item) =>
              item.file.attachmentPath === file.attachmentPath &&
              item.file.filePath === file.filePath
          )}
        />
      ))}
      {scoped && imGroup && selected && sharing !== undefined && groupMessageId && (
        <BotImFileShare client={props.client} group={imGroup} name={selected.name} size={selected.size}
          source={{ kind: "delivery", assistantMessageId: groupMessageId, callId, fileIndex: sharing }}
          onClose={() => setSharing(undefined)}
          onSent={receipt => { setStatuses(previous => [receipt, ...(previous ?? [])]); setSharing(undefined) }} />
      )}
    </div>
  )
}
