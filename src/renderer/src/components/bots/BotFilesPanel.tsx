import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  File,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  Send,
  Share2
} from "lucide-react"
import { BotDetailCard } from "./BotDetailsPane"
import { toast } from "sonner"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription
} from "@/components/ui/dialog"
import { BotFileAction, BotFileMenu } from "./BotFileMenu"
import { beginOpenResourcePreviewIntent, emitOpenResourcePreview, type OpenResourcePreviewDetail } from "@/lib/resource-preview-events"
import { BotFileDeliveryPreview } from "./BotMessageFilePreview"
import { BotImFileShare } from "./BotImFileShare"
import { imFileScope, type BotImConversation } from "../../../../shared/bots/im-channel"
import type { WorkspaceFileScanEntry } from "../../../../shared/workspace-file-scan"
import { botLibraryGroups } from "@/lib/bot-library-view"
import type { BotClient, BotDefinition, BotFilePage } from "../../../../shared/bots/contracts"

const relativeId = (path: string) => path.replace(/^\/+/, "")
const message = (error: unknown) => (error instanceof Error ? error.message : "文件操作失败")
type BotFilesPanelProps = {
  bot?: BotDefinition
  peers?: BotDefinition[]
  client: BotClient
  group?: { id: string; name: string }
  imGroup?: BotImConversation
  conversationThreadId?: string
  projectMainThreadId?: string
  refreshKey?: string
}

export function BotFilesPanel(props: BotFilesPanelProps) {
  // Never reuse a page, scan cursor or open menu across two workspaces of the same Bot.
  if (props.imGroup) {
    const scope = imFileScope(props.imGroup)
    if (!scope || scope.botId !== props.bot?.id || scope.threadId === props.bot.threadId || props.group ||
        props.projectMainThreadId || !props.client.im?.listGroupFiles) return null
    return <WorkspaceFiles key={JSON.stringify([props.client.hostId, scope])} {...props} />
  }
  const scope = props.projectMainThreadId ?? props.group?.id ?? props.conversationThreadId ?? props.bot?.id
  return <WorkspaceFiles key={scope} {...props} />
}

function WorkspaceFiles({
  bot, peers = [], client, group, imGroup, conversationThreadId, projectMainThreadId, refreshKey = ""
}: BotFilesPanelProps) {
  const botId = bot?.id
  const groupId = group?.id
  // The keyed parent remounts us on every change of thread or binding version.
  const [scope] = useState(() => imGroup && imFileScope(imGroup))
  const [query, setQuery] = useState("")
  const [shareFile, setShareFile] = useState<WorkspaceFileScanEntry>()
  const [preview, setPreview] = useState<OpenResourcePreviewDetail | null>(null)
  const threadId =
    scope?.threadId ?? projectMainThreadId ?? conversationThreadId ?? (group ? `group-files-${group.id}` : (bot?.threadId ?? ""))
  const [page, setPage] = useState<BotFilePage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [cursor, setCursor] = useState<string>()
  const [sharing, setSharing] = useState<string | null>(null)
  const [target, setTarget] = useState("")
  const [mutating, setMutating] = useState(false)
  const scan = useRef<string | null>(null),
    mutation = useRef(false)
  // This is a file library, not a directory browser. Keep the bounded scan/paging protocol.
  const files = page?.files.filter((file) => !file.is_dir) ?? []
  const groups = useMemo(() => botLibraryGroups(page?.files ?? []), [page])
  useEffect(() => {
    let disposed = false
    setLoading(true)
    setError(null)
    const load = async () => {
      let next: BotFilePage
      if (scope) {
        const term = query.trim().toLocaleLowerCase()
        let start = cursor
        // Keep only one matching page. A search may have to advance past non-matching pages.
        do {
          next = await client.im!.listGroupFiles!(scope, start)
          if (disposed || !term) break
          next = { ...next, files: next.files.filter(item => !item.is_dir && item.path.toLocaleLowerCase().includes(term)) }
          // The scanner advances internally and reuses its scan ID within a segment.
          start = next.cursor ?? undefined
        } while (start && !next.files.length)
      } else if (projectMainThreadId !== undefined) {
        if (!botId || groupId) throw new Error("项目资料归属无效")
        next = await client.listFiles(botId, cursor, undefined, undefined, projectMainThreadId)
      } else if (groupId) {
        next = await client.listGroupFiles(groupId, cursor)
      } else {
        if (!botId) throw new Error("Bot 不存在")
        await client.open(botId)
        next = await client.listFiles(botId, cursor)
      }
      if (disposed) {
        if (next.cursor) await client.cancelFileList(next.cursor)
        return
      }
      scan.current = next.cursor
      setPage(next)
    }
    const run = () => void load()
      .catch((cause) => {
        if (disposed) return
        if (scope || projectMainThreadId !== undefined) setPage(null)
        setError(message(cause))
      })
      .finally(() => {
        if (!disposed) setLoading(false)
      })
    const timer = scope && query && !cursor ? setTimeout(run, 200) : undefined
    if (!timer) run()
    return () => {
      disposed = true
      clearTimeout(timer)
    }
  }, [botId, groupId, client, cursor, revision, projectMainThreadId, scope, query])
  useEffect(
    () => () => {
      if (scan.current) void client.cancelFileList(scan.current).catch(() => {})
    },
    [client]
  )
  const refresh = useCallback(async () => {
    const previousScan = scan.current
    scan.current = null
    if (previousScan) void client.cancelFileList(previousScan).catch(() => {})
    setCursor(undefined)
    setRevision((value) => value + 1)
  }, [client])
  const previousRefreshKey = useRef(refreshKey)
  useEffect(() => {
    if (previousRefreshKey.current === refreshKey) return
    previousRefreshKey.current = refreshKey
    void refresh().catch((cause) => setError(message(cause)))
  }, [refreshKey, refresh])
  const mutate = async (run: () => Promise<unknown>) => {
    if (mutation.current) return
    mutation.current = true
    setMutating(true)
    try {
      await run()
    } catch (cause) {
      toast.error(message(cause))
    } finally {
      mutation.current = false
      setMutating(false)
    }
  }
  return (
    <BotDetailCard className="bot-files-panel" title={scope ? "本群资料" : "最近修改"} label="工作资料" actions={
        <>
          <button
            className="bot-icon-button"
            aria-label="刷新资料"
            disabled={loading}
            onClick={() => void refresh().catch((cause) => toast.error(message(cause)))}
          >
            <RefreshCw size={15} />
          </button>
          <button
            className="bot-icon-button"
            aria-label="添加资料"
            title={projectMainThreadId ? "复制文件到当前项目目录" : "添加资料"}
            disabled={mutating || !bot || bot.archived || bot.deleting || (!!scope && !client.im?.importGroupFiles)}
            onClick={() =>
              void mutate(async () => {
                if (!bot) return
                if (scope) {
                  if (!(await client.im!.importGroupFiles!(scope)).length) return
                  setQuery("")
                } else await client.importFiles(bot.id, group?.id, undefined, undefined, projectMainThreadId)
                await refresh()
              })
            }
          >
            <Plus size={17} />
          </button>
        </>
      }>
      {scope && <div className="bot-im-library">
        <label><Search size={14} aria-hidden="true" />
          <input type="search" aria-label="搜索本群资料" placeholder="搜索文件名或路径" value={query} onChange={event => {
            setPage(null)
            setQuery(event.currentTarget.value)
            void refresh()
          }} />
        </label>
        <p>添加资料不会自动发送到招乎群。</p>
      </div>}
      {loading && (
        <div className="flex justify-center py-5">
          <Loader2 className="animate-spin" size={18} />
        </div>
      )}
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      {!loading && page && files.length === 0 && (
        <p className="bot-detail-empty">
          {page.cursor ? "本页没有文件，可继续查看下一页。" : query.trim() ? "未找到匹配的文件" : "暂无资料"}
        </p>
      )}
      <div className="bot-file-list">
        {groups.map(({ label, files: entries }) => (
          <section className="bot-library-group" key={label} aria-label={label}>
            <h3>{label}</h3>
            {entries.map(({ file, timeLabel }) => (
              <div key={file.path} className="bot-file-row">
                <button
                  className="bot-file-name"
                  title={file.path}
                  onClick={() => {
                    if (scope) return void mutate(async () => {
                      const intentId = beginOpenResourcePreviewIntent(threadId)
                      const result = await client.im!.previewGroupFile!(scope, relativeId(file.path))
                      setPreview({ intentId, threadId, filePath: result.filePath, workspacePathKind: "absolute",
                        externalPreviewGrant: result.grant })
                    })
                    emitOpenResourcePreview({
                      threadId,
                      filePath: relativeId(file.path),
                      workspacePathKind: "relative"
                    })
                  }}
                >
                  <File size={20} strokeWidth={1.4} aria-hidden="true" />
                  <span className="bot-library-file-label">
                    <span>{file.path.split(/[\\/]/).pop() || relativeId(file.path)}</span>
                    {timeLabel && (
                      <time
                        dateTime={file.modified_at}
                        title={`修改于 ${new Date(file.modified_at!).toLocaleString()}`}
                      >
                        {timeLabel}
                      </time>
                    )}
                  </span>
                </button>
                <BotFileMenu
                  name={file.path}
                  saveDisabled={mutating || (!!scope && !client.im?.exportGroupFile)}
                  onSave={() => void mutate(() => {
                    const id = relativeId(file.path)
                    if (scope) return client.im!.exportGroupFile!(scope, id)
                    if (group) return client.exportGroupFile(group.id, id)
                    return client.exportFile(bot!.id, id, undefined, undefined, undefined, projectMainThreadId)
                  })}
                >
                  {scope ? (
                    <BotFileAction
                      disabled={mutating || !client.im?.sendGroupFile || file.size === undefined || !file.modified_at}
                      onClick={() => setShareFile(file)}
                    >
                      <Send size={14} />
                      发送到群
                    </BotFileAction>
                  ) : projectMainThreadId === undefined && peers.length > 0 && (
                    <BotFileAction
                      disabled={!bot}
                      onClick={() => {
                        setTarget("")
                        setSharing(relativeId(file.path))
                      }}
                    >
                      <Share2 size={14} />
                      分享给 Bot
                    </BotFileAction>
                  )}
                </BotFileMenu>
              </div>
            ))}
          </section>
        ))}
      </div>
      {page?.cursor && (
        <button
          className="bot-files-next"
          disabled={loading}
          onClick={() => {
            if (cursor === page.cursor) setRevision(value => value + 1)
            else setCursor(page.cursor!)
          }}
        >
          下一页
        </button>
      )}
      {scope && imGroup && preview && <BotFileDeliveryPreview client={client} threadId={threadId}
        name={imGroup.title} botId={scope.botId} imConversationId={scope.bindingId} presentation="dialog"
        request={preview} clear={() => setPreview(null)} />}
      {scope && imGroup && shareFile?.size !== undefined && shareFile.modified_at &&
        <BotImFileShare group={imGroup} client={client} name={shareFile.path.split(/[\\/]/).pop() || shareFile.path} size={shareFile.size}
          source={{ kind: "library", fileId: relativeId(shareFile.path), size: shareFile.size, modifiedAt: shareFile.modified_at }}
          onClose={() => setShareFile(undefined)} />}
      {sharing && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open && !mutating) setSharing(null)
          }}
        >
          <DialogContent data-bot-settings className="sm:max-w-sm">
            <DialogHeader>
              <DialogTitle>分享资料</DialogTitle>
              <DialogDescription>
                将此文件的副本加入所选 Bot 的工作资料。后续修改不会自动同步。
              </DialogDescription>
            </DialogHeader>
            <label className="bot-field">
              接收 Bot
              <select value={target} onChange={(event) => setTarget(event.target.value)}>
                <option value="">选择 Bot</option>
                {peers
                  .filter(
                    (peer) => (group || peer.id !== bot?.id) && !peer.archived && !peer.deleting
                  )
                  .map((peer) => (
                    <option key={peer.id} value={peer.id}>
                      {peer.name}
                    </option>
                  ))}
              </select>
            </label>
            <button
              className="bot-browser-control justify-center"
              disabled={!target || mutating || !bot}
              onClick={() =>
                void mutate(async () => {
                  if (!bot) return
                  await client.shareFile(bot.id, sharing, target, group?.id)
                  setSharing(null)
                  toast.success("资料已分享")
                })
              }
            >
              分享文件副本
            </button>
          </DialogContent>
        </Dialog>
      )}
    </BotDetailCard>
  )
}
