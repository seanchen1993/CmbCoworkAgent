import { useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { useDesignCanvasOcclusion } from "@/lib/design-canvas-visibility"
import {
  isSkillCatalogFresh,
  projectChatSkillCatalog,
  revalidateSkillCatalog,
  subscribeSkillCatalogInvalidation,
  type SkillCatalogSnapshot
} from "@/lib/app-catalog-cache"
import { threadDraftIncarnation } from "@/lib/bot-conversation-draft"
import {
  formatDesignSnapshotPrompt,
  type DesignComposerHandoff
} from "@/lib/design-attachment-handoff"
import { isSkillDisabled } from "@/lib/skill-ids"
import { selectThreadSummary, useAppStore } from "@/lib/store"
import { useThreadContext } from "@/lib/thread-context"
import type { Thread } from "@/types"
import type { CanvasAttachment } from "../../../../../shared/design-canvas"
import type { CodegenCanvasScope, CodegenScope } from "../../../../../shared/design-codegen"
import {
  getDisplayThreadTitle,
  hasOrdinaryLocalConversationShape,
  isRegularChatThread
} from "../../../../../shared/thread-search-scope"
import { getDesignSessionClient } from "../session-client"
import { isSameGitWorkspacePath, normalizeGitWorkspacePathKey } from "../../../../../shared/workspace-path"
import { DesignScopePicker } from "./DesignScopePicker"

export function DesignCodegenDialog({
  sessionId,
  onClose
}: {
  sessionId: string
  onClose: () => void
}) {
  const [loadedScope, setLoadedScope] = useState<{
    attachment: CanvasAttachment
    scope: CodegenCanvasScope
    workspacePath?: string | null
  }>()
  const scope = loadedScope?.scope
  const [kind, setKind] = useState<CodegenScope["kind"]>("selected-layers")
  const [artboards, setArtboards] = useState<string[]>([])
  const [target, setTarget] = useState("")
  const [pickedWorkspace, setPickedWorkspace] = useState<string>()
  const [pickingWorkspace, setPickingWorkspace] = useState(false)
  const [query, setQuery] = useState("")
  const [scopeVersion, setScopeVersion] = useState(0)
  const [loadingScope, setLoadingScope] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const sending = useRef(false)
  const [skillPath, setSkillPath] = useState("")
  const [instructions, setInstructions] = useState("")
  const [catalog, setCatalog] = useState<SkillCatalogSnapshot>()
  const [catalogError, setCatalogError] = useState(false)
  const [catalogRevision, setCatalogRevision] = useState(0)
  const [committed, setCommitted] = useState(false)
  const newThread = useRef<Thread | undefined>(undefined)
  const committedHandoff = useRef<DesignComposerHandoff | undefined>(undefined)
  const liveDialog = useRef(false)
  const threadContext = useThreadContext()
  const pluginVersion = useAppStore((state) => state.pluginVersion)
  const lastRequest = useRef<{ fingerprint: string; requestId: string } | undefined>(undefined)
  const client = getDesignSessionClient()
  const threads = useAppStore((state) => state.threads)
  const hasMore = useAppStore((state) => state.threadDirectoryHasMore)
  const loadingMore = useAppStore((state) => state.threadDirectoryLoadingMore)
  const choices = threads.filter(
    (thread) =>
      isRegularChatThread(thread) &&
      hasOrdinaryLocalConversationShape(thread.metadata ?? {}) &&
      typeof thread.metadata?.workspacePath === "string" &&
      thread.metadata.workspacePath.trim()
  )
  const targetWorkspace = pickedWorkspace ?? loadedScope?.workspacePath ?? ""
  const workspaces = [...new Map(
    [loadedScope?.workspacePath, ...choices.map(thread => String(thread.metadata?.workspacePath)), pickedWorkspace]
      .flatMap(workspace => workspace ? [[normalizeGitWorkspacePathKey(workspace) || workspace, workspace] as const] : [])
  ).values()]
  const search = query.trim().toLowerCase().replace(/\\/g, "/")
  const filteredChoices = choices.filter(thread =>
    thread.thread_id === target || !search ||
    getDisplayThreadTitle(thread).toLowerCase().includes(search) ||
    String(thread.metadata?.workspacePath).replace(/\\/g, "/").toLowerCase().includes(search)
  )
  useDesignCanvasOcclusion(true)

  const catalogFresh = isSkillCatalogFresh(catalog ?? null, pluginVersion)
  const skills = useMemo(() => {
    if (!catalog || !catalogFresh) return []
    const { skills, disabledSkillIds } = projectChatSkillCatalog(catalog)
    return skills.filter((skill) => !isSkillDisabled(skill, disabledSkillIds))
  }, [catalog, catalogFresh])
  const selectedSkill = skills.find((skill) => skill.path === skillPath)

  useEffect(() => {
    liveDialog.current = true
    return () => {
      liveDialog.current = false
    }
  }, [])
  useEffect(
    () =>
      subscribeSkillCatalogInvalidation(() => {
        setCatalogRevision((revision) => revision + 1)
      }),
    []
  )
  useEffect(() => {
    let live = true
    setCatalogError(false)
    void revalidateSkillCatalog(pluginVersion).then(
      (snapshot) => {
        if (live) setCatalog(snapshot)
      },
      () => {
        if (live) setCatalogError(true)
      }
    )
    return () => {
      live = false
    }
  }, [catalogRevision, pluginVersion])

  useEffect(() => {
    let live = true
    setLoadingScope(true)
    const attachment = client.getCanvasAttachment(sessionId)
    const workspacePath = client.get(sessionId)?.workspacePath
    void (
      attachment
        ? window.api.design.describeScope(attachment).then((scope) => ({
            attachment,
            scope,
            workspacePath
          }))
        : Promise.reject(new Error("画布尚未就绪"))
    )
      .then((next) => {
        if (!live) return
        setLoadedScope(next)
        if (!next.scope.selection.length) setKind("selected-artboards")
        setArtboards((previous) =>
          previous.filter((id) => next.scope.artboards.some((board) => board.id === id))
        )
      })
      .catch((error) => {
        if (!live) return
        setLoadedScope(undefined)
        setError(`无法读取画布选区，请刷新后重试。 ${error.message}`)
      })
      .finally(() => {
        if (live) setLoadingScope(false)
      })
    return () => {
      live = false
    }
  }, [client, scopeVersion, sessionId])

  const nodeIds = kind === "selected-layers" ? (scope?.selection ?? []) : artboards
  async function pickWorkspace() {
    if (pickingWorkspace || sending.current) return
    setPickingWorkspace(true)
    setError("")
    try {
      const result = await window.api.file.selectDirectory({ title: "选择目标代码目录" })
      if (liveDialog.current && !result.canceled && result.filePaths[0]) setPickedWorkspace(result.filePaths[0])
    } catch (error) {
      if (liveDialog.current) setError(error instanceof Error ? error.message : "无法选择目标代码目录")
    } finally {
      if (liveDialog.current) setPickingWorkspace(false)
    }
  }

  async function openConversation() {
    if (
      sending.current || pickingWorkspace ||
      (!committedHandoff.current &&
        (!loadedScope || loadingScope || !nodeIds.length || (skillPath && !selectedSkill)))
    )
      return
    sending.current = true
    setBusy(true)
    setError("")
    try {
      const store = useAppStore.getState()
      let handoff = committedHandoff.current
      if (!handoff && loadedScope) {
        const { attachment, scope, workspacePath: sourceWorkspace } = loadedScope
        const session = client.get(sessionId)
        if (
          attachment.attachmentId !== client.getCanvasAttachment(sessionId)?.attachmentId ||
          session?.workspacePath !== sourceWorkspace
        ) {
          throw new Error("画布连接或工作区已变更，请刷新选区")
        }

        let thread = target ? selectThreadSummary(store, target) :
          newThread.current && selectThreadSummary(store, newThread.current.thread_id)
        const cachedWorkspace = thread?.metadata?.workspacePath
        if (!target && (typeof cachedWorkspace !== "string" ||
          (cachedWorkspace !== targetWorkspace && !isSameGitWorkspacePath(cachedWorkspace, targetWorkspace)))) {
          if (!session || !sourceWorkspace || !targetWorkspace) throw new Error("请选择目标代码目录")
          thread = await store.createThread(
            { title: session.meta.title, workspacePath: targetWorkspace, agentMode: "normal" },
            { selectIf: () => false }
          )
          newThread.current = thread
        }
        const workspacePath = thread?.metadata?.workspacePath
        if (!thread || typeof workspacePath !== "string" || !workspacePath.trim()) {
          throw new Error("编码会话已不可用，请重新选择")
        }

        const selection = {
          ...attachment,
          threadId: thread.thread_id,
          pageId: scope.pageId,
          expectedRevision: scope.revision,
          scope: { kind, nodeIds },
          requireSameWorkspace: !target && (sourceWorkspace === targetWorkspace ||
            isSameGitWorkspacePath(sourceWorkspace, targetWorkspace)) ? (true as const) : undefined,
          expectedTargetWorkspace: target ? workspacePath : targetWorkspace
        }
        const fingerprint = JSON.stringify(selection)
        if (lastRequest.current?.fingerprint !== fingerprint) {
          lastRequest.current = { fingerprint, requestId: crypto.randomUUID() }
        }
        const attached = await window.api.design.attachToThread({
          ...selection,
          requestId: lastRequest.current.requestId
        })
        handoff = {
          snapshotId: attached.snapshotId,
          expiresAt: attached.expiresAt,
          threadId: attached.threadId,
          incarnation: threadDraftIncarnation(thread),
          workspacePath,
          prompt: formatDesignSnapshotPrompt(attached, instructions),
          skill: selectedSkill && {
            name: selectedSkill.name,
            path: selectedSkill.path,
            pluginId: selectedSkill.pluginId
          }
        }
        committedHandoff.current = handoff
        threadContext
          .getThreadActions(handoff.threadId)
          .setDesignHandoff(handoff.snapshotId, handoff)
        setCommitted(true)
      }
      if (handoff && liveDialog.current) {
        await store.selectThread(handoff.threadId)
        onClose()
      }
    } catch (error) {
      const action = committedHandoff.current ? "无法打开会话" : "无法附加设计快照"
      setError(`${action}。 ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !sending.current && !pickingWorkspace) onClose()
      }}
    >
      <DialogContent className="max-h-[88vh] overflow-y-auto" data-cmb-modal-dialog="true">
        <DialogHeader>
          <DialogTitle>生成代码</DialogTitle>
          <DialogDescription>
            将只读设计快照附加到编码会话，在会话中查看并发送生成请求。
          </DialogDescription>
        </DialogHeader>
        <DesignScopePicker
          title="设计范围"
          scope={scope}
          kind={kind}
          artboards={artboards}
          disabled={busy || committed}
          onKindChange={setKind}
          onArtboardsChange={setArtboards}
          onRefresh={() => {
            setError("")
            setLoadingScope(true)
            setScopeVersion((version) => version + 1)
          }}
        />
        {loadingScope && (
          <p role="status" className="text-sm text-muted-foreground">
            正在读取选区…
          </p>
        )}
        <label className="space-y-2 text-sm">
          <span className="font-medium">搜索编码会话</span>
          <input
            className="w-full rounded-md border border-input bg-background px-2 py-1.5"
            value={query}
            placeholder="按会话标题或工作区路径搜索"
            disabled={busy || committed}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <label className="space-y-2 text-sm">
          <span className="font-medium">编码会话</span>
          <select
            className="w-full rounded-md border border-input bg-background px-2 py-1.5"
            value={target}
            disabled={busy || committed}
            onChange={(event) => setTarget(event.target.value)}
          >
            <option value="">{newThread.current ? "继续使用新建会话" : "新建编码会话"}</option>
            {filteredChoices
              .filter((thread) => thread.thread_id !== newThread.current?.thread_id)
              .map((thread) => (
                <option key={thread.thread_id} value={thread.thread_id}>
                  {getDisplayThreadTitle(thread)} · {String(thread.metadata?.workspacePath)}
                </option>
              ))}
          </select>
        </label>
        {!target && (
          <div className="flex items-end gap-2">
            <label className="min-w-0 flex-1 space-y-2 text-sm">
              <span className="font-medium">目标代码目录</span>
              <select
                className="w-full rounded-md border border-input bg-background px-2 py-1.5"
                value={workspaces.find(workspace => workspace === targetWorkspace ||
                  isSameGitWorkspacePath(workspace, targetWorkspace)) ?? ""}
                disabled={busy || committed || pickingWorkspace}
                onChange={(event) => setPickedWorkspace(event.target.value)}
              >
                {!workspaces.length && <option value="">请选择目录</option>}
                {workspaces.map(workspace => <option key={workspace} value={workspace}>{workspace}</option>)}
              </select>
            </label>
            <Button type="button" variant="outline" disabled={busy || committed || pickingWorkspace}
              onClick={() => void pickWorkspace()}>选择目标文件夹</Button>
          </div>
        )}
        {hasMore && (
          <Button
            type="button"
            variant="ghost"
            disabled={busy || committed || loadingMore}
            onClick={() => {
              void useAppStore
                .getState()
                .loadMoreThreads()
                .catch(() => setError("无法加载更多会话，请重试。"))
            }}
          >
            {loadingMore ? "正在加载会话…" : "加载更多会话"}
          </Button>
        )}
        <label className="space-y-2 text-sm">
          <span className="font-medium">技能（可选）</span>
          <select
            className="w-full rounded-md border border-input bg-background px-2 py-1.5"
            value={skillPath}
            disabled={busy || committed}
            onChange={(event) => setSkillPath(event.target.value)}
          >
            <option value="">不指定技能</option>
            {skillPath && !selectedSkill && <option value={skillPath}>所选技能已不可用</option>}
            {skills.map((skill) => (
              <option key={skill.path} value={skill.path}>
                {skill.name} · {skill.pluginName || "本地"}
              </option>
            ))}
          </select>
        </label>
        {catalogError && (
          <p role="status" className="text-sm text-muted-foreground">
            暂时无法读取技能目录。可先附加快照，在会话中选择技能。
          </p>
        )}
        <label className="space-y-2 text-sm">
          <span className="font-medium">生成要求（可选）</span>
          <textarea
            className="min-h-20 w-full rounded-md border border-input bg-background px-2 py-1.5"
            value={instructions}
            maxLength={12000}
            disabled={busy || committed}
            onChange={(event) => setInstructions(event.target.value)}
          />
        </label>
        {error && (
          <p role="alert" className="break-words text-sm text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button
            type="button"
            disabled={
              busy || pickingWorkspace ||
              (!committed &&
                (loadingScope || !nodeIds.length || (Boolean(skillPath) && !selectedSkill)))
            }
            onClick={() => void openConversation()}
          >
            {busy ? "正在打开…" : committed ? "打开会话" : "附加并打开会话"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
