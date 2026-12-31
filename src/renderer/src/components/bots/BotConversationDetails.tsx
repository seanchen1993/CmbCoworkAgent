import { useRef, type ReactNode, type Ref } from "react"
import { Brain, Settings2, X } from "lucide-react"
import { Tabs, TabsContent } from "@/components/ui/tabs"
import { AttachmentArchive } from "@/components/chat/AttachmentQa"
import { fairTextEnabled } from "@/lib/attachment-write-rollout"
import { botFileRefreshKey } from "@/lib/bot-task-view"
import type { BotClient, BotDefinition, BotSnapshot, BotTask } from "../../../../shared/bots/contracts"
import type { BotWorkItem, BotWorkSummary } from "../../../../shared/bots/work"
import { BotAvatar } from "./BotAvatar"
import { BotAvatarEditor } from "./BotAppearancePicker"
import { BotDetailCard, BotDetailRow, BotDetailsPane, BotDetailTabs } from "./BotDetailsPane"
import { BotFilesPanel } from "./BotFilesPanel"
import { BotMemoryPanel } from "./BotMemoryPanel"
import { BotNameInput } from "./BotNameInput"
import { BotPanelDivider } from "./BotPanelDivider"
import { BotProfileLabel } from "./BotProfileLabel"
import { BotSchedulePanel } from "./BotSchedulePanel"
import { BotTaskBrowser } from "./BotTaskBrowser"
import { BotWorkPanel } from "./BotWorkPanel"
import type { ReferenceWork } from "./BotWorkReference"
import type { useBotWorks } from "./use-bot-works"
import { clampBotPanelWidth, type BotViewState } from "./view-store"

export type ProjectConversationScope = {
  projectId: string
  spaceId: string
  botId: string
  threadId: string
}

type ConversationScope = ({ kind: "project" } & ProjectConversationScope) | {
  kind: "personal"
  threadId: string
  audience: string
  memoryGroupLabels: Map<string, string>
  activeWorkId?: string | null
  selectedWork: BotWorkItem | null
  desktopScheduleWork?: BotWorkItem
  workDeletionPending: boolean
  conversationClient: BotClient
}

export function BotConversationDetails({
  client, bot: selected, scope, snapshot, stateLabel, tasks, works, open, width, onResize,
  detailTab, setDetailTab, menu, imEntry, recentActivity, closeTrigger, onClose, onEdit, selectWork,
  referenceWork, captureWorkNavigation, onPreview
}: {
  client: BotClient
  bot: BotDefinition
  scope: ConversationScope
  snapshot: BotSnapshot | null
  stateLabel?: string
  tasks: BotTask[]
  works: ReturnType<typeof useBotWorks>
  open: boolean
  width: number
  onResize(width: number): void
  detailTab: BotViewState["detailTab"]
  setDetailTab(tab: BotViewState["detailTab"]): void
  menu: ReactNode
  imEntry?: ReactNode
  recentActivity: ReactNode
  closeTrigger?: Ref<HTMLButtonElement>
  onClose(): void
  onEdit(trigger: HTMLButtonElement): void
  selectWork(id: string | null): void
  referenceWork?: ReferenceWork
  captureWorkNavigation?(): () => boolean
  onPreview?(work: BotWorkSummary, trigger: HTMLButtonElement): void
}) {
  const memoryTriggerRef = useRef<HTMLButtonElement>(null)
  const personal = scope.kind === "personal" ? scope : undefined
  const { activeWorkId, desktopScheduleWork, workDeletionPending } = personal ?? {}
  const selectedWork = personal?.selectedWork ?? null
  const selectedThreadId = scope.threadId
  const projectMainThreadId = scope.kind === "project" ? scope.threadId : undefined
  const conversationAudience = scope.kind === "project" ? `space:${scope.spaceId}` : scope.audience
  const memoryGroup = scope.kind === "project" ? conversationAudience : selected.threadContext?.groupScopeId
  const peers = personal ? snapshot?.bots ?? [] : []
  const disabled = Boolean(selected.archived || selected.deleting)

  return (
    <>
      {open && <BotPanelDivider kind="detail" width={clampBotPanelWidth("detail", width)} onChange={onResize} />}
      <BotDetailsPane open={open} label="Bot 详情" conversationId={activeWorkId ?? projectMainThreadId ?? selected.id}>
        <div className="bot-detail-actions">
          {menu}
          <button
            className="bot-icon-button"
            ref={closeTrigger}
            aria-label="关闭详情"
            onClick={onClose}
          >
            <X size={19} />
          </button>
        </div>
        {activeWorkId ? (
          <div className="bot-task-detail-owner">
            <BotAvatar color={selected.color} shape={selected.shape} size={24} animated={false} />
            <span>{selected.name}</span>
          </div>
        ) : <div className="bot-profile" key={`profile:${selected.id}`}>
          <BotAvatarEditor
            bot={selected}
            client={client}
          />
          <div className="bot-profile-identity">
            <BotNameInput
              name={selected.name}
              version={selected.version}
              label="Bot 名称"
              maxLength={80}
              disabled={Boolean(stateLabel || selected.deleting)}
              onSave={(name, expectedVersion) =>
                client.update({ ...selected, name, expectedVersion })
              }
            />
            <BotProfileLabel
              bot={selected}
              client={client}
              disabled={Boolean(stateLabel || selected.deleting)}
            />
          </div>
          {(stateLabel || selected.archived) && <span>{stateLabel ?? "已归档"}</span>}
          {projectMainThreadId && <p className="bot-shared-profile-note">Bot 资料和职责由所有关联会话共享</p>}
        </div>}
        <Tabs
          value={detailTab === "memory" ? "details" : detailTab}
          onValueChange={(tab) => {
            if (tab === "details" || tab === "files" || tab === "computer") setDetailTab(tab)
          }}
        >
          <BotDetailTabs label="Bot 详情导航" tabs={["details", "files", "computer"]}
            onDetails={detailTab === "memory" ? () => setDetailTab("details") : undefined} />
          <TabsContent
            value={detailTab === "memory" ? "details" : detailTab}
            className="mt-0"
          >
            {activeWorkId &&
            !selectedWork &&
            (detailTab === "files" || detailTab === "computer") ? (
              <div className="bot-detail-section" role="status">
                <p>{workDeletionPending
                  ? "删除待完成"
                  : works.error ?? "正在读取任务会话，资源面板暂不可用…"}</p>
                {!workDeletionPending && <button onClick={() => void works.refresh()}>重试</button>}
                <button onClick={() => selectWork(null)}>返回主对话</button>
              </div>
            ) : selectedWork?.source && selectedWork.source.transport !== "im" &&
              (detailTab === "files" || detailTab === "computer") ? (
              <div className="bot-detail-section" role="note">
                外部接入仅支持文字；此工作无法访问本机资料库和电脑。
              </div>
            ) : detailTab === "files" ? (
              <BotFilesPanel
                projectMainThreadId={projectMainThreadId}
                key={selectedThreadId}
                bot={selected}
                peers={peers}
                client={personal?.conversationClient ?? client}
                conversationThreadId={selectedThreadId}
                refreshKey={botFileRefreshKey(tasks)}
              />
            ) : detailTab === "computer" ? (
              <BotTaskBrowser
                projectMainThreadId={projectMainThreadId}
                key={selected.id}
                botId={selected.id}
                mainScope={selected.id}
                client={client}
                works={[...works.priority, ...works.items.filter(item => !works.priority.some(p => p.id === item.id))]}
                selectedWork={selectedWork}
                onWork={id => selectWork(id)}
              />
            ) : detailTab === "memory" ? (
              <BotMemoryPanel
                projectMainThreadId={projectMainThreadId}
                key={`${client.hostId}:${selected.id}`}
                bot={selected}
                client={client}
                peers={memoryGroup ? [] : peers}
                groupId={memoryGroup}
                groupLabels={personal?.memoryGroupLabels}
                onBack={() => {
                  setDetailTab("details")
                  requestAnimationFrame(() => memoryTriggerRef.current?.focus())
                }}
              />
            ) : (
              <div className="bot-detail-cards">
                <BotDetailCard label="Bot 设置">
                  {personal && client.hostId === "local" && !selected.archived && !selected.deleting &&
                    fairTextEnabled("bot-private") && (!activeWorkId || (
                      selectedWork?.userControl && !selectedWork.userControl.stopping &&
                      !selectedWork.source && selectedWork.audienceKey === "desktop" &&
                      !selectedWork.deletionPending && !selectedWork.deletionCommitted
                    )) && (
                    <AttachmentArchive scope={{
                      kind: "bot", botId: selected.id, threadId: selectedThreadId,
                      ...(activeWorkId ? { workId: activeWorkId } : {}),
                      entry: "bot-private", fairText: true
                    }} />
                  )}
                  <BotDetailRow label="职责与设置" icon={<Settings2 size={16} aria-hidden="true" />}
                    description={selected.instructions?.trim()} onClick={event => onEdit(event.currentTarget)} />
                  <BotDetailRow ref={memoryTriggerRef} label="管理记忆" icon={<Brain size={16} aria-hidden="true" />}
                    onClick={() => setDetailTab("memory")} />
                  {imEntry}
                </BotDetailCard>
                {recentActivity}
                <BotWorkPanel
                  projectMainThreadId={projectMainThreadId}
                  key={`${client.hostId}:${selected.id}`}
                  client={client}
                  botId={selected.id}
                  controller={works}
                  selected={selectedWork}
                  onSelect={selectWork}
                  onReference={referenceWork}
                  captureWorkNavigation={captureWorkNavigation}
                  onPreview={onPreview}
                  disabled={disabled}
                />
                <BotSchedulePanel
                  projectMainThreadId={projectMainThreadId}
                  key={desktopScheduleWork?.id ?? selected.id}
                  botId={selected.id}
                  client={client}
                  work={desktopScheduleWork}
                  readOnly={disabled}
                  allowCreate={
                    !activeWorkId ||
                    client.hostId !== "local" ||
                    Boolean(
                      desktopScheduleWork &&
                        desktopScheduleWork.state === "active" &&
                        !desktopScheduleWork.dispatchStopped &&
                        (!desktopScheduleWork.conversation ||
                          desktopScheduleWork.conversation.state === "bound")
                    )
                  }
                  schedules={(snapshot?.schedules ?? []).filter(
                    (item) =>
                      item.botId === selected.id &&
                      (item.audienceKey ?? "desktop") ===
                        (selectedWork?.audienceKey ?? conversationAudience) &&
                      (!desktopScheduleWork ||
                        item.workId === desktopScheduleWork.id ||
                        item.workMonitor?.workId === desktopScheduleWork.id)
                  )}
                />
              </div>
            )}
          </TabsContent>
        </Tabs>
      </BotDetailsPane>
    </>
  )
}
