import { lazy, Suspense, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { useDocumentPortal } from "@/lib/document-preview-panel"
import { Download, Loader2 } from "lucide-react"
import { toast } from "sonner"
import {
  type OfficeFilePreviewAdapter,
  type TextFilePreviewAdapter
} from "@/components/tabs/FileViewer"
import { LazyFileViewer } from "@/components/tabs/lazy-file-viewer"
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import { useResourcePreviewRequest } from "@/lib/use-resource-preview-request"
import type { OpenResourcePreviewDetail } from "@/lib/resource-preview-events"
import { isHarnessPluginRunArtifactGrantFresh } from "@/lib/harness-plugin-run-artifacts"
import { LOCAL_BOT_HOST_ID, type BotClient } from "../../../../shared/bots/contracts"
import type { WorkspaceFilePreviewSource } from "../../../../shared/workspace-file-preview"
import { BotJsonFilePreview } from "./BotJsonFilePreview"

const botJsonFilePreview: TextFilePreviewAdapter = {
  extensions: ["json"],
  component: BotJsonFilePreview,
  readBudget: { maxBytes: 1024 * 1024, maxPages: 32 }
}

const OfficePreview = lazy(() =>
  import("./BotOfficeFilePreview").then((module) => ({ default: module.BotOfficeFilePreview }))
)
const botOfficeFilePreview: OfficeFilePreviewAdapter = {
  extensions: ["docx", "xlsx"],
  component: (props) => (
    <Suspense fallback={<div className="p-6 text-muted-foreground">正在加载文档…</div>}>
      <OfficePreview {...props} />
    </Suspense>
  )
}

type BotFilePreviewProps = {
  botId: string
  projectMainThreadId?: string
  projectWorkId?: string
  presentation?: "panel" | "dialog"
  groupId?: string
  imConversationId?: string
  threadId: string
  name: string
  client: BotClient
}

/** Reuse the workbench's ordered preview requests, bound to the message's owning thread. */
export function BotMessageFilePreview(props: BotFilePreviewProps) {
  const { request, clear } = useResourcePreviewRequest(props.threadId)
  return <BotFileDeliveryPreview {...props} request={request} clear={clear} />
}

function BotFilePanel({ children, clear, intent }: { children: ReactNode; clear(): void; intent: number }) {
  const { show, target } = useDocumentPortal()
  const clearRef = useRef(clear)
  useLayoutEffect(() => { clearRef.current = clear }, [clear])
  useLayoutEffect(() => { show(() => clearRef.current(), intent) }, [show, intent])
  return target && createPortal(children, target)
}

function BotFileDialog({ children, clear }: { children: ReactNode; clear(): void }) {
  return (
    <Dialog open onOpenChange={(open) => !open && clear()}>
      <DialogContent
        aria-describedby={undefined}
        className="flex h-[90dvh] max-w-[min(64rem,94vw)] flex-col gap-0 p-0"
      >
        <DialogTitle className="sr-only">文件预览</DialogTitle>
        {children}
      </DialogContent>
    </Dialog>
  )
}

/** The caller owns the preview lifetime; threadId remains the exact read-only delivery source. */
export function BotFileDeliveryPreview({
  botId,
  projectMainThreadId,
  projectWorkId,
  presentation = "panel",
  groupId,
  imConversationId,
  threadId,
  name,
  client,
  ownerThreadId,
  request,
  clear
}: BotFilePreviewProps & {
  /** Cross-thread previews isolate cancellation by their visible owner without changing source identity. */
  ownerThreadId?: string
  request: OpenResourcePreviewDetail | null
  clear(): void
}) {
  const transport = useMemo<BotClient["filePreview"]>(() => {
    if (!groupId && !projectMainThreadId && !projectWorkId) return client.filePreview
    const scoped = (source: WorkspaceFilePreviewSource): WorkspaceFilePreviewSource => {
      if (source.threadId === undefined) return source
      if (groupId) return { ...source, botGroupId: groupId }
      if (!projectMainThreadId || source.threadId !== threadId || (!projectWorkId && threadId !== projectMainThreadId))
        throw new Error("项目文件不属于当前会话")
      return { ...source, botProjectOwnerId: botId,
        ...(projectWorkId ? { botProjectWork: { workId: projectWorkId, parentThreadId: projectMainThreadId } } : {}) }
    }
    return {
      ...client.filePreview,
      readFilePreview: input => client.filePreview.readFilePreview({ ...input, source: scoped(input.source) }),
      openMediaPreview: input => client.filePreview.openMediaPreview(
        input.botDeliveryImage ? input : { ...input, source: scoped(input.source) })
    }
  }, [client, groupId, projectMainThreadId, projectWorkId, botId, threadId])
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const resolveExternalPreviewGrant = useMemo(() => {
    const source = request?.botDeliverySource
    const initialGrant = request?.externalPreviewGrant
    if (
      !request || !initialGrant || source?.threadId !== threadId ||
      groupId || imConversationId || client.hostId !== LOCAL_BOT_HOST_ID || !client.authorizeDeliveredFile
    ) return undefined

    let grant = initialGrant
    let expiresAt = request.externalPreviewGrantExpiresAt
    let pending: Promise<string> | undefined
    return async () => {
      if (isHarnessPluginRunArtifactGrantFresh(grant, expiresAt)) return grant
      pending ??= client.authorizeDeliveredFile!(source).then(result => {
        if (result.filePath !== request.filePath)
          throw new Error("原交付附件路径已变化，请重新打开。")
        grant = result.grant
        expiresAt = result.expiresAt
        return grant
      }).finally(() => { pending = undefined })
      return pending
    }
  }, [client, groupId, imConversationId, request, threadId])
  if (!request) return null
  const fileName = (request.markdownBasePath ?? request.filePath).split(/[\\/]/).pop()
  const save = async () => {
    if (savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      if (request.botDeliverySource && client.exportDeliveredFile) {
        await client.exportDeliveredFile(request.botDeliverySource)
      } else if (imConversationId) {
        if (!client.im?.exportFile) throw new Error("当前主机不支持保存招乎群文件")
        await client.im.exportFile(botId, imConversationId, request.filePath, undefined, fileName)
      } else if (groupId) await client.exportGroupFile(groupId, request.filePath, fileName)
      else await client.exportFile(botId, request.filePath, undefined, projectWorkId, fileName,
        ...(projectWorkId || projectMainThreadId === undefined ? [] : [projectMainThreadId]))
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "文件保存失败，请重试")
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }
  const Preview = presentation === "dialog" ? BotFileDialog : BotFilePanel
  return (
    <Preview clear={clear} intent={request.intentId} key={request.intentId}>
      <section aria-label={fileName} data-bot-file-preview className="flex h-full min-h-0 flex-col">
        <header
          className={`flex shrink-0 items-center gap-3 border-b px-4 py-2 ${presentation === "dialog" ? "min-h-12 pr-12" : "min-h-10"}`}
        >
          <h2 className="min-w-0 flex-1 truncate text-sm font-medium" title={fileName}>{fileName}</h2>
          <span className="sr-only">{name}的工作成果</span>
          {(!request.externalPreviewGrant || (request.botDeliverySource && client.exportDeliveredFile)) && (
            <button
              type="button"
              className="rounded-md p-1 text-muted-foreground hover:bg-muted disabled:opacity-50"
              aria-label="保存工作成果"
              title="保存到本机"
              disabled={saving}
              onClick={() => void save()}
            >
              {saving ? <Loader2 size={16} className="animate-spin" /> : <Download size={16} />}
            </button>
          )}
        </header>
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          <Suspense fallback={<div role="status" className="p-6 text-muted-foreground">正在打开文件…</div>}>
            <LazyFileViewer
              key={`${threadId}:${request.intentId}`}
              threadId={threadId}
              filePath={request.filePath}
              markdownBasePath={request.markdownBasePath}
              workspacePathKind={request.workspacePathKind}
              externalFullPath={request.externalPreviewGrant ? request.filePath : undefined}
              externalPreviewGrant={request.externalPreviewGrant}
              resolveExternalPreviewGrant={resolveExternalPreviewGrant}
              botDeliveryMarkdown={request.botDeliverySource}
              botDelivery={request.botDelivery}
              transport={transport}
              cacheNamespace={`bot:${client.hostId}:`}
              reloadToken={request.intentId}
              requestLane={ownerThreadId
                ? `bot-delivery:${client.hostId}:${ownerThreadId}:${threadId}`
                : `bot-message:${client.hostId}:${threadId}`}
              htmlPreviewPolicy="workspace-scripted"
              textPreview={botJsonFilePreview}
              officePreview={botOfficeFilePreview}
            />
          </Suspense>
        </div>
      </section>
    </Preview>
  )
}
