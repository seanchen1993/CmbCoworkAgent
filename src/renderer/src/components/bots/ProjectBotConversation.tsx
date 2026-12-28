import { lazy, Suspense, useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import { MoreHorizontal, Pin, PinOff, Settings2 } from "lucide-react"
import { toast } from "sonner"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { TooltipProvider } from "@/components/ui/tooltip"
import { botChatAccent } from "@/lib/bot-chat-accent"
import { referenceBotConversationDraft } from "@/lib/bot-conversation-draft"
import { botConversationState, BOT_TASK_STATE_LABELS } from "@/lib/bot-task-view"
import { useChatSourceNavigation } from "@/lib/chat-source-navigation"
import { closeDocumentPanel, useDocumentPanelOpen } from "@/lib/document-preview-panel"
import { useThreadContext } from "@/lib/thread-context"
import type { BotClient, BotDefinition, BotSnapshot } from "../../../../shared/bots/contracts"
import { botProjectBrowserScope, type BotProjectConfig, type BotWorkSummary } from "../../../../shared/bots/work"
import { ProjectImBindingDialog } from "../task-board/ProjectImBindingDialogs"
import { botMessageChannels } from "@/lib/bot-message-channels"
import { BotChannelEntry, BotMessageChannelsDialog } from "./BotMessageChannels"
import { BotBrowserHelpCard } from "./BotBrowserHelpCard"
import { BotConversation } from "./BotConversation"
import { BotConversationDetails, type ProjectConversationScope } from "./BotConversationDetails"
import { BotConversationHeader } from "./BotConversationHeader"
import { BotRecentActivity } from "./BotRecentActivity"
import { BotWorkPreview } from "./BotWorkPreview"
import { BotWorkQuestions } from "./BotWorkQuestions"
import { canReferenceWork, type ReferenceWork } from "./BotWorkReference"
import { useBotWorks } from "./use-bot-works"
import { clampBotPanelWidth, DEFAULT_BOT_VIEW, useBotViewStore, type BotViewState } from "./view-store"
import "./bots.css"

const BotEditor = lazy(() => import("./BotEditor").then(m => ({ default: m.BotEditor })))

type Preview = { id: string; title: string; trigger: HTMLButtonElement; progress: boolean }

export function ProjectBotConversation({
  client, bot, snapshot, project, config, title, projectActionsContainer, onOpenWork, onOpenBot,
  onOpenGroup, onSettings, onBound
}: {
  client: BotClient
  bot: BotDefinition
  snapshot: BotSnapshot
  project: ProjectConversationScope
  config: BotProjectConfig
  title: string
  projectActionsContainer?: HTMLDivElement | null
  onOpenWork(id: string): void
  onOpenBot?(id: string): void
  onOpenGroup?(id: string): void
  onSettings?(): void
  onBound(): void
}) {
  const { threadId, spaceId, projectId } = project
  // The embedded project view keeps its existing toolbar, composer and binding flow.
  const channels = projectActionsContainer === undefined && !onSettings && client.im && client.projectConfig
    ? botMessageChannels(bot, snapshot, config) : undefined
  const [panel, setPanel] = useState<"overview" | { kind: "dm" | "group"; replaceBindingId?: string }>()
  const openChannels = () => setPanel("overview")
  const group = snapshot.syncAppChatToGroup ? config.imChannels?.find(
    channel => channel.channelType === "group" && channel.state === "active"
  ) : undefined
  const projectGroup = group?.bindingId ? snapshot.imConversations?.find(item =>
    item.id === group.bindingId && item.botId === bot.id && item.spaceProjectId === projectId &&
    item.threadId === threadId && item.state === "active") : undefined
  const audience = `space:${spaceId}`
  const tasks = useMemo(() => snapshot.tasks.filter(task => task.botId === bot.id &&
    (task.spaceId === spaceId || (!task.spaceId && task.threadId === threadId))), [snapshot.tasks, bot.id, spaceId, threadId])
  const mainTasks = tasks.filter(task => task.threadId === threadId)
  const schedules = snapshot.schedules.filter(item => item.botId === bot.id && item.audienceKey === audience)
  const backgroundBusy = !!snapshot.backgroundThreads?.includes(threadId)
  const state = botConversationState(mainTasks, undefined, backgroundBusy)
  const readOnly = Boolean(bot.archived || bot.deleting)
  const view = useBotViewStore(store => store.hosts[client.hostId] ?? DEFAULT_BOT_VIEW)
  const update = (patch: Partial<BotViewState>) => useBotViewStore.getState().update(client.hostId, patch)
  const pinnedIds = view.pinnedProjectIds ?? []
  const pinned = pinnedIds.includes(projectId)
  const documentOpen = useDocumentPanelOpen()
  const workspace = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const [tab, setTab] = useState<BotViewState["detailTab"]>("details")
  const [editor, setEditor] = useState<HTMLElement>()
  const [preview, updatePreview] = useState<Preview>()
  const navigation = useRef(0)
  const captureWorkNavigation = useCallback(() => {
    const intent = navigation.current
    return () => workspace.current !== null && navigation.current === intent
  }, [])
  const setPreview = (next?: Preview) => {
    navigation.current++
    updatePreview(next)
  }
  // The same chat can be embedded between two other panels. Measure its available width.
  const [narrow, setNarrow] = useState(true)
  const [panelOpen, setPanelOpen] = useState<boolean>()
  const open = !documentOpen && !!panelOpen
  // Presence can mount the button after the parent layout effect has run.
  const closeTrigger = useCallback((button: HTMLButtonElement | null) => {
    if (button && narrow && open && !document.activeElement?.closest(".bot-details")) {
      button.focus({ preventScroll: true })
    }
  }, [narrow, open])
  useLayoutEffect(() => {
    const element = workspace.current!
    const resize = () => {
      const overlay = element.clientWidth < 720 || window.innerWidth <= 900
      setNarrow(overlay)
      // Only the first measurement chooses a default. Resizing must keep an in-progress editor mounted.
      setPanelOpen(previous => previous ?? (!overlay && view.detailOpen))
    }
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(element)
    window.addEventListener("resize", resize)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", resize)
    }
  }, [view.detailOpen])
  const restoreFocus = useRef(false)
  useLayoutEffect(() => {
    if (!open && restoreFocus.current) {
      trigger.current?.focus({ preventScroll: true })
      restoreFocus.current = false
    }
  }, [open])
  const setOpen = (next: boolean) => {
    if (next) closeDocumentPanel()
    restoreFocus.current = !next
    setPreview(undefined)
    setPanelOpen(next)
    if (!narrow) update({ detailOpen: next })
  }
  const works = useBotWorks(client, open || preview ? bot.id : undefined, null, snapshot.revision,
    "desktop", preview?.id, audience, "directory", threadId)
  const inProject = (work: BotWorkSummary) => work.botId === bot.id && work.spaceId === spaceId &&
    work.parentThreadId === threadId && work.projectId === projectId &&
    (!("audienceKey" in work) || work.audienceKey === audience)
  const current = works.preview && inProject(works.preview) ? works.preview : null
  const browser = current?.execution?.waitingFor.find(wait => wait.kind === "browser")
  const openPreview = (id: string, button: HTMLButtonElement, title: string, progress = false) =>
    setPreview({ id, trigger: button, title, progress })
  const select = (id: string | null) => {
    setPreview(undefined)
    if (id) onOpenWork(id)
  }
  const returnToParent = (messageId?: string, withWorkReference = false) => {
    setPreview(undefined)
    if (narrow) setPanelOpen(false)
    if (messageId) useChatSourceNavigation.getState().request({ threadId, messageId, ordinal: 0, withWorkReference })
  }
  const context = useThreadContext()
  const reference: ReferenceWork | undefined = !readOnly && !group && client.hostId === "local" ?
    (work, messageId) => {
      if (!inProject(work) || !canReferenceWork(work, threadId)) {
        toast.error("任务所属项目或状态已变化，请重新选择。")
        return
      }
      const error = referenceBotConversationDraft(context, client.hostId, {
        botId: bot.id, workId: work.id, title: work.title, threadId: work.threadId, parentThreadId: threadId
      }, threadId)
      if (error) toast.error(error)
      else returnToParent(messageId, true)
    } : undefined

  return (
    <TooltipProvider delayDuration={250} skipDelayDuration={150}>
      <div ref={workspace} className="bots-workspace bot-project-conversation" data-overlay={narrow || undefined}
        data-details-open={open} data-document-open={documentOpen || undefined}
        onKeyDown={event => {
          if (event.key === "Escape" && !event.defaultPrevented && narrow && open && !preview && !editor &&
            event.target instanceof Element && event.target.closest(".bot-details")) setOpen(false)
        }}
        style={{ "--bot-detail-width": `${clampBotPanelWidth("detail", view.detailWidth)}px`,
          ...(view.accentMode === "bot" ? botChatAccent(bot.color) : {}) } as CSSProperties}>
        <div className="bots-conversation" inert={narrow && open} data-bot-floating-chat={!group || undefined}>
          <BotConversationHeader bot={bot} hostId={client.hostId} open={open} triggerRef={trigger}
            actionsContainer={projectActionsContainer} projectTitle={title} onToggle={() => setOpen(!open)} />
          <BotConversation bot={bot} projectConversation={project} client={client}
            channelHint={channels && { label: channels.label, compact: channels.compact, onOpen: openChannels }}
            workRevision={snapshot.revision} bots={snapshot.bots} groups={snapshot.groups}
            imGroups={snapshot.imConversations} onOpenBot={onOpenBot} onOpenGroup={onOpenGroup}
            projectGroup={projectGroup} projectGroupBound={!!group} tasks={mainTasks} schedules={schedules}
            backgroundBusy={backgroundBusy} collaborationPending={snapshot.collaborationThreads?.includes(threadId)}
            onConfigureModel={() => setEditor(trigger.current ?? undefined)}
            captureWorkNavigation={captureWorkNavigation} onOpenWork={select} onPreviewWork={openPreview} />
        </div>
        {narrow && open && <div aria-hidden="true" className="bot-project-scrim" onClick={() => setOpen(false)} />}
        <BotConversationDetails client={client} bot={bot} scope={{ kind: "project", ...project }}
          snapshot={snapshot} tasks={tasks} works={works} open={open} width={view.detailWidth}
          stateLabel={state ? BOT_TASK_STATE_LABELS[state] : undefined}
          onResize={detailWidth => update({ detailWidth })} detailTab={tab}
          setDetailTab={next => { setPreview(undefined); setTab(next) }}
          closeTrigger={closeTrigger} onClose={() => setOpen(false)} onEdit={setEditor} selectWork={select}
          captureWorkNavigation={captureWorkNavigation} referenceWork={reference} onPreview={(work, button) => openPreview(work.id, button, work.title)}
          recentActivity={open && <BotRecentActivity client={client} botId={bot.id} threadId={threadId}
            projectMainThreadId={threadId} audience={audience} tasks={tasks} revision={snapshot.revision}
            directory={works} onReference={reference}
            onOpen={(work, button) => openPreview(work.id, button, work.title, true)} />}
          imEntry={channels && <BotChannelEntry channels={channels} onOpen={openChannels} />}
          menu={<Popover>
            <PopoverTrigger asChild>
              <button type="button" className="bot-icon-button" aria-label="更多项目操作"><MoreHorizontal size={20} /></button>
            </PopoverTrigger>
            <PopoverContent data-bot-popup align="end" className="bot-workspace-menu rounded-xl p-1.5">
              <button className="flex w-full items-center rounded-md p-2 text-sm hover:bg-accent"
                onClick={() => update({ pinnedProjectIds: pinned ? pinnedIds.filter(id => id !== projectId) : [projectId, ...pinnedIds] })}>
                {pinned ? <PinOff className="mr-2 size-4" /> : <Pin className="mr-2 size-4" />}
                {pinned ? "取消置顶项目会话" : "置顶项目会话"}
              </button>
              {onSettings && <button className="flex w-full items-center rounded-md p-2 text-sm hover:bg-accent" onClick={onSettings}>
                <Settings2 className="mr-2 size-4" />项目设置与绑定
              </button>}
            </PopoverContent>
          </Popover>} />
        {channels && panel && (panel === "overview" ?
          <BotMessageChannelsDialog client={client} bot={bot} channels={channels}
            project={{ config, title, refresh: onBound }} onClose={() => setPanel(undefined)}
            onSetup={kind => setPanel({ kind, replaceBindingId: kind === "group" ? channels.group?.bindingId : undefined })} />
        : <ProjectImBindingDialog client={client} bot={bot} onClose={() => setPanel(undefined)}
            target={{ projectId, projectName: title, spaceId, initialKind: panel.kind,
              createGroup: panel.kind === "group" ? { threadId, onConnected: onBound } : undefined,
              replaceBindingId: panel.replaceBindingId, onBound: () => { setPanel(undefined); onBound() } }} />)}
        {preview && <BotWorkPreview key={preview.id} client={client} foreground title={preview.title}
          projectMainThreadId={threadId} overlay={narrow}
          work={current?.deletionCommitted ? null : current}
          directoryError={works.preview && !current ? "当前项目中找不到该任务。" :
            current?.deletionCommitted ? "任务已删除。" : works.previewError ?? works.error}
          activeTask={current ? tasks.findLast(task => task.threadId === current.threadId && !task.injectedInto &&
            (task.state === "running" || task.state === "waiting_user")) : undefined}
          timeline={{ startOpen: preview.progress, tasks, schedules, onSource: returnToParent }}
          pendingQuestion={current && !current.deletionPending && !current.deletionCommitted && <>
            <BotWorkQuestions projectWork client={client} botId={bot.id} workId={current.id} tasks={tasks}
              checkSavedQuestion={current.execution?.waitingFor.some(wait => wait.kind === "user_input") ||
                (current.boardStatus === "blocked" && current.blockedInfo?.kind === "user_input")} />
            {browser && <BotBrowserHelpCard client={client} instruction={browser.instruction}
              scopeId={botProjectBrowserScope(threadId, bot.id, current.id)} />}
          </>}
          onReference={reference} onRefresh={() => void works.refresh()} readOnly={readOnly}
          onOpen={() => select(current?.id ?? null)}
          onOpenMain={() => returnToParent(current?.resultPublicationId ?? current?.timelinePublication?.messageId)}
          onDismiss={focus => {
            setPreview(undefined)
            if (focus) (preview.trigger.isConnected ? preview.trigger : trigger.current)?.focus({ preventScroll: true })
          }} />}
        {editor && <Suspense fallback={null}><BotEditor bot={bot} client={client} sharedProfile
          onClose={() => setEditor(undefined)} onSaved={() => setEditor(undefined)} returnFocusTo={editor} /></Suspense>}
      </div>
    </TooltipProvider>
  )
}
