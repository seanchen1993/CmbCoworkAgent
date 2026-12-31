import { canRetryDmBinding } from "@/lib/bot-message-channels"
import { botChannelPolicy } from "../../../../shared/bots/channel-policy"
import { ImMentionLabels } from "./ImMentionLabels"
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react"
import {
  ArrowRight,
  ArrowRightLeft,
  ArrowUpRight,
  Check,
  ChevronDown,
  Copy,
  MessageCircle,
  RefreshCw,
  Users
} from "lucide-react"
import "./bot-im-channel-dialog.css"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { BotImGroupMembers } from "./BotImGroupMembers"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import { supportsGroupPersonalChannel, usesBotMainThread, type BotGroupContextSelection, type BotImBinding, type BotImConversation, type BotImReplacement } from "../../../../shared/bots/im-channel"
import type { BotMockFeedEntry } from "../../../../shared/bots/mock-channel"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import {
  ZhaohuGroupMethod, ZhaohuGroupName, ZhaohuGroupFooter,
  ZhaohuGroupResult, type GroupCreationOutcome
} from "./ZhaohuGroupCreation"
import { ZhaohuGroupMembers } from "./ZhaohuGroupMembers"
import { handleDirectoryEscape, useGroupInvitees } from "./use-group-invitees"
import { useZhaohuGroupDraft } from "./use-zhaohu-group-draft"
import { BotGroupChatStart } from "./BotGroupChatStart"
import { groupStartDraft, useGroupStartSelection } from "./use-group-start-selection"
import { BotImGroupConnection } from "./BotImGroupConnection"
import { BotImBindingReceipt } from "./BotImBindingReceipt"
import { botErrorMessage } from "@/lib/bot-error-message"
import { refreshBotImHistory } from "@/lib/bot-im-history"
import { cn } from "@/lib/utils"

const bindingLabels = {
  pending: "等待绑定",
  active: "已绑定",
  revoked: "已撤销",
  expired: "指令已过期"
}
const states: Record<string, string> = {
  queued: "等待执行",
  running: "正在处理",
  waiting_user: "等待处理",
  completed: "已回复",
  failed: "执行失败",
  cancelled: "已停止",
  interrupted: "执行已中断，请核对",
  pending: "等待网关接收",
  sending: "正在回传",
  accepted: "网关已接收",
  blocked: "回传已阻止",
  unknown: "结果待核对",
  outcome_unknown: "结果待核对"
}
const button = "bot-im-connect-button"
const zhaohuBotMention = "@CMBDevClaw Bot"
function importSummary(history: boolean, workCount: number, workspace: boolean) {
  return [workCount ? `${workCount} 项任务` : "", history ? "私聊记录" : "", workspace ? "私聊工作空间" : ""]
    .filter(Boolean).join("、")
}

function bindingSection(binding: BotImBinding) {
  if (binding.state === "revoked" || binding.state === "expired") return "history"
  return binding.localError ? "failed" : binding.state
}

function BindingSections({ bindings, partial, currentLabel = "当前接入", onCollapseHistory, children }: {
  bindings: BotImBinding[]
  partial: boolean
  currentLabel?: string
  onCollapseHistory(): void
  children(binding: BotImBinding): ReactNode
}) {
  const sections: Record<ReturnType<typeof bindingSection>, BotImBinding[]> = {
    active: [], pending: [], failed: [], history: []
  }
  for (const binding of bindings) sections[bindingSection(binding)].push(binding)
  const { active, pending, failed, history } = sections
  // The gateway pages all states together. A partial page cannot establish a total.
  const count = (n: number) => partial ? `已加载 ${n}` : n
  const section = (label: string, items: BotImBinding[]) => (
    <section className="bot-im-connect-section" aria-label={label}>
      <h3>{label} <span>{count(items.length)}</span></h3>
      {items.map(children)}
    </section>
  )
  return <>
    {section(currentLabel, active)}
    {failed.length > 0 && section("需要处理", failed)}
    {pending.length > 0 && section("待绑定指令", pending)}
    {history.length > 0 && (
      <details className="bot-im-connect-archive" onToggle={event => {
        if (!event.currentTarget.open) onCollapseHistory()
      }}>
        <summary>
          历史接入记录 <span>{count(history.length)}</span>
          <ChevronDown size={14} aria-hidden="true" />
        </summary>
        {history.map(children)}
      </details>
    )}
  </>
}

interface BindingOperation {
  operationId: string
  selection?: BotGroupContextSelection
  replace?: BotImReplacement | null
  label?: string
}

function readOperation(key: string): BindingOperation | null {
  const saved = localStorage.getItem(key)
  if (!saved) return null
  try {
    return JSON.parse(saved)
  } catch {
    localStorage.removeItem(key)
    return null
  }
}

export interface SpaceImDialogTarget {
  projectId: string
  projectName: string
  spaceId: string
  initialKind?: "group" | "dm"
  replaceBindingId?: string
  syncedGroupName?: string
  /** The project toolbar can open before the first project conversation. */
  createGroup?: { threadId: string | null; initialCreate?: boolean; backLabel?: string; onConnected(): void }
  onBound?: () => void | Promise<void>
}

export function BotImChannelDialog(props: Parameters<typeof ChannelSetup>[0]) {
  const [personal, setPersonal] = useState(false)
  const group = props.group
  const canManagePersonal = group && !group.spaceProjectId && group.state === "active" &&
    group.bindingVersion && group.threadId && supportsGroupPersonalChannel(group.contextMode ?? "independent")
  if (personal && canManagePersonal) return <ChannelSetup {...props} key={group.id + ":" + group.bindingVersion}
    group={undefined} dmConversation={group} initialKind="dm" onOpenMain={undefined}
    onClose={() => setPersonal(false)} />
  return <ChannelSetup {...props} onPersonal={canManagePersonal ? () => setPersonal(true) : undefined} />
}

function ChannelSetup({
  client,
  bot,
  onClose,
  onOpenWork,
  onOpenMain,
  onOpenConversation,
  onOpenSettings,
  group,
  mainGroup,
  dmConversation,
  onPersonal,
  initialKind,
  spaceProject
}: {
  client: BotClient
  bot: BotDefinition
  onClose(): void
  onOpenWork(id: string): void
  onOpenMain?(): void
  onOpenConversation?(bindingId: string): void | Promise<void>
  onOpenSettings?(): void
  group?: BotImConversation
  mainGroup?: BotImConversation
  dmConversation?: BotImConversation
  onPersonal?(): void
  initialKind?: "group" | "dm"
  spaceProject?: SpaceImDialogTarget
}) {
  const api = client.im!
  // A linked main chat keeps the ordinary DM destination across group changes.
  const dmGroup = dmConversation && dmConversation.contextMode !== "connect_current"
    ? { id: dmConversation.id, version: dmConversation.bindingVersion! } : undefined
  const relatedGroup = dmConversation ?? mainGroup
  const syncGroup = relatedGroup && botChannelPolicy(relatedGroup.publicationMode).conversation ? relatedGroup.title : spaceProject?.syncedGroupName
  const dmNote = syncGroup
    ? `App 和招乎私聊中的新消息、附件及 Bot 回复都会同步到「${syncGroup}」，群成员可见。`
    : "招乎私聊和 App 共用本群的记录与任务。日常对话不会自动发群，群内回复可能参考这里的讨论。"
  const spaceGroup = spaceProject && (spaceProject.initialKind ?? "group") === "group"
  const projectCreation = spaceGroup ? spaceProject.createGroup : undefined
  const projectSelection: BotGroupContextSelection | undefined = spaceProject && {
    mode: "space_connect", spaceId: spaceProject.spaceId, projectId: spaceProject.projectId,
    ...(spaceProject.replaceBindingId ? { replaceBindingId: spaceProject.replaceBindingId } : {})
  }
  const boundCallback = useRef<string | null>(null)
  const groupId = group?.id
  const sourceBindingId = group?.bindingId
  const groupKey = groupId ? `bot-im-reconnect:${client.hostId}:${bot.id}:${groupId}` : null
  const savedReceipt = () => groupKey && localStorage.getItem(groupKey + ":receipt")
  const [groupBinding, setGroupBinding] = useState<BotImBinding | null>()
  const titleRef = useRef<HTMLHeadingElement>(null)
  const formId = useId()
  const [status, setStatus] = useState<Awaited<ReturnType<typeof api.status>> | null>(null)
  const [targets, setTargets] = useState<BotImBinding[]>([])
  const [targetId, setTargetId] = useState("")
  const [loadedTargetsKey, setLoadedTargetsKey] = useState<string | null>(null)
  const targetGeneration = useRef(0)
  const [targetError, setTargetError] = useState<string | null>(null)
  const [retryOperation, setRetryOperation] = useState<BindingOperation | null>(null)
  const [switchNotice, setSwitchNotice] = useState<string | null>(null)
  const [bindings, setBindings] = useState<BotImBinding[]>([])
  const [cursor, setCursor] = useState<string | null>(null)
  const [kind, setKind] = useState<"dm" | "group">(
    dmConversation ? "dm" : spaceProject ? spaceProject.initialKind ?? "group" : group ? "group" : initialKind ?? "dm"
  )
  const [groupStart, setGroupStart] = useState(() => groupStartDraft())
  const [newGroup, setNewGroup] = useState(projectCreation?.initialCreate ?? false)
  const [created, setCreated] = useState<GroupCreationOutcome>()
  const creation = useZhaohuGroupDraft(bot.name, projectCreation && spaceProject ? {
    groupName: spaceProject.projectName.slice(0, 97) + "协作群",
    source: { type: "harness_project", id: spaceProject.projectId }
  } : { groupName: bot.name + "协作群" }, projectCreation ? spaceProject?.projectName : undefined)
  const invitees = useGroupInvitees()
  const resetDraft = creation.reset
  const { setSelected: setInvitees } = invitees
  const resetCreation = useCallback(() => {
    resetDraft()
    setInvitees([])
  }, [resetDraft, setInvitees])
  // Availability is checked by the main process before it reserves a binding.
  const chooseMethod = (!spaceProject || !!projectCreation) && !group && kind === "group"
  const creating = chooseMethod && newGroup && !retryOperation
  const creationBlock = bot.archived || bot.deleting ? "请先恢复 Bot，再创建群聊。"
    : !api.createGroup ? "当前版本不支持创建招乎群，请更新 App。"
    : !status?.connected || !status.scope ? "连接招乎后即可创建群聊。"
    : !status.available ? "当前连接未开启 Bot 接入，请联系管理员。" : undefined
  const [receiptId, setReceiptId] = useState<string | null>(savedReceipt)
  const [copyFeedback, setCopyFeedback] = useState<{
    id: string
    version: number
    state: "copying" | "copied" | "failed"
  } | null>(null)
  const [showCopyCheck, setShowCopyCheck] = useState(false)
  const [selected, setSelected] = useState<string | null>(savedReceipt)
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null)
  const [entries, setEntries] = useState<BotMockFeedEntry[]>([])
  const [historyCursor, setHistoryCursor] = useState<string | null>(null)
  const [historyNotice, setHistoryNotice] = useState<string | null>(null)
  const historyWindow = useRef<{
    id: string
    items: BotMockFeedEntry[]
    before: string | null
  } | null>(null)
  const removedBindings = useRef(new Set<string>())
  const loadedBindingPages = useRef(false)
  const [busy, setBusy] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const newInstruction = useRef<string | null>(null)
  const copyButton = useRef<HTMLButtonElement>(null)
  const [error, setError] = useState<string | null>(null)
  const live = useRef(true)
  const loading = useRef(false)
  const connectionScope = useRef<string | null>(null)
  const accountScope = useRef<string | undefined>(undefined)
  const selection = useRef(selected)
  selection.current = selected
  const merge = (values: BotImBinding[]) =>
    setBindings(old => {
      const next = new Map(old.map(binding => [binding.id, binding]))
      for (const binding of values) {
        const previous = next.get(binding.id)
        if (previous && (previous.version > binding.version ||
          (previous.state !== "pending" && binding.state === "pending"))) continue
        // Some gateway list responses omit the one-time code returned by create.
        const keepCode = binding.state === "pending" && !binding.instruction &&
          previous?.state === "pending" && previous.version === binding.version
        next.set(binding.id, keepCode ? { ...binding, instruction: previous.instruction } : binding)
      }
      return [...next.values()]
        .filter(value => !["revoked", "expired"].includes(value.state) || !removedBindings.current.has(value.id))
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
    })

  const refresh = useCallback(async () => {
    if (loading.current) return
    loading.current = true
    setRefreshing(true)
    try {
      const next = await api.status()
      if (!live.current) return
      setStatus(next)
      const scope = next.scope ?? "default"
      const accountChanged = accountScope.current !== undefined && accountScope.current !== next.accountScope
      accountScope.current = next.accountScope
      // A lost socket has no principal. Only a change of desktop identity, gateway
      // or subsequently authenticated principal invalidates the user's draft.
      if (accountChanged || (next.available && connectionScope.current !== null && connectionScope.current !== scope)) {
        connectionScope.current = null
        setGroupStart(groupStartDraft())
        setRecentWorks(undefined)
        setGroupBinding(undefined)
        resetCreation()
        setNewGroup(false)
        setCreated(undefined)
        setCopyFeedback(null)
        setBindings([])
        setCursor(null)
        loadedBindingPages.current = false
        removedBindings.current.clear()
        historyWindow.current = null
        setExpandedHistoryId(null)
        if (!groupId) {
          setReceiptId(null)
          selection.current = null
          setSelected(null)
        }
        setEntries([])
        setHistoryCursor(null)
      }
      if (!next.available) {
        setGroupBinding(undefined)
        setError(null)
        return
      }
      connectionScope.current = scope
      if (groupId) {
        const id = selection.current
        const binding = await api.conversationBinding(bot.id, groupId)
        if (!live.current) return
        setGroupBinding(binding)
        if (binding && id) {
          const receipt = await api.conversationBinding(bot.id, groupId, id)
          if (!live.current || id !== selection.current) return
          if (receipt) merge([receipt])
          else {
            localStorage.removeItem(groupKey + ":receipt")
            setReceiptId(null)
            setSelected(null)
          }
        }
        setError(null)
        return
      }
      const page = await api.list(bot.id)
      if (!live.current) return
      merge(page.items)
      if (!loadedBindingPages.current) setCursor(page.before)
      setError(null)
    } catch (e) {
      if (live.current) {
        if (groupId) setGroupBinding(undefined)
        setError(botErrorMessage(e))
      }
    } finally {
      loading.current = false
      if (live.current) setRefreshing(false)
    }
  }, [api, bot.id, groupId, groupKey, resetCreation])
  useEffect(() => {
    live.current = true
    void refresh()
    const timer = setInterval(() => {
      void refresh()
    }, 5000)
    return () => {
      live.current = false
      clearInterval(timer)
    }
  }, [refresh])
  const visibleBindings = spaceProject ? bindings.filter(binding =>
    binding.kind === (spaceGroup ? "group" : "dm") && binding.spaceProjectId === spaceProject.projectId
  ) : bindings.filter(binding => (!dmConversation || binding.kind === "dm") && !binding.spaceProjectId && binding.dmGroup?.id === dmGroup?.id &&
    binding.dmGroup?.version === dmGroup?.version)
  const chosen = visibleBindings.find(binding => binding.id === selected)
  const chosenSection = chosen && bindingSection(chosen)
  useEffect(() => {
    historyWindow.current = null
    setExpandedHistoryId(null)
    setEntries([])
    setHistoryCursor(null)
    setHistoryNotice(null)
  }, [selected, chosenSection])
  useEffect(() => { void refresh() }, [selected, refresh])
  useEffect(() => {
    const id = expandedHistoryId
    if (!id || selected !== id || receiptId === id || !status?.available) return
    let active = true
    let reading = false
    const readHistory = async () => {
      if (reading) return
      reading = true
      const old = historyWindow.current
      const window = old?.id === id ? old : { items: [], before: null }
      const items = window.items
      try {
        const next = await refreshBotImHistory(window, before => api.history(bot.id, id, before),
          () => active && selection.current === id && historyWindow.current === old && window.items === items)
        if (!next) return
        historyWindow.current = { id, items: next.items, before: next.before }
        setEntries(next.items)
        setHistoryCursor(next.before)
        setHistoryNotice(next.overlap ? null : "新消息较多，已展示最近记录；可以继续查看更早记录。")
      } catch (e) {
        if (active) setHistoryNotice(botErrorMessage(e))
      } finally {
        reading = false
      }
    }
    void readHistory()
    const timer = setInterval(() => void readHistory(), 5000)
    return () => { active = false; clearInterval(timer) }
  }, [api, bot.id, expandedHistoryId, selected, receiptId, status?.available])
  useEffect(() => {
    if (copyFeedback?.state !== "copied") return
    // Restore the copy action, but keep its result visible on the pending receipt.
    const timer = setTimeout(() => setShowCopyCheck(false), 1800)
    return () => clearTimeout(timer)
  }, [copyFeedback])
  const action = async (run: () => Promise<void>) => {
    setBusy(true)
    setError(null)
    try {
      await run()
    } catch (e) {
      if (live.current) setError(botErrorMessage(e))
    } finally {
      if (live.current) setBusy(false)
    }
  }
  const createKey = groupKey ?? `bot-im-create:${client.hostId}:${status?.scope ?? "default"}:${bot.id}:${kind}` +
    (spaceProject ? `:${spaceProject.projectId}:${spaceProject.replaceBindingId ?? ""}` :
      dmGroup ? `:group:${dmGroup.id}:${dmGroup.version}` : "")
  // A binding retry carries the authenticated scope (createKey). Editable
  // choices, including the recent task snapshot, belong to the desktop login.
  const draftKey = JSON.stringify([client.hostId, bot.id, kind, status?.accountScope])
  const {
    selection: startSelection, shared, needsImport, awaitingRecent, includeWorkspaceFiles,
    legacyTaskRetry, setRecentWorks, picker
  } = useGroupStartSelection({
    bot, works: client.works, groupStart, createKey: draftKey, enabled: !spaceGroup && kind === "group",
    reconnecting: !!groupId, retrying: !!retryOperation, retrySelection: retryOperation?.selection
  })
  const targetLoading = !!api.replacementTargets && !creating && !groupId && !spaceGroup &&
    !!status?.available && loadedTargetsKey !== createKey
  const target = targets.find((binding) => binding.kind === kind && binding.id === targetId)
  const loadTargets = useCallback(async () => {
    const generation = ++targetGeneration.current
    setLoadedTargetsKey(null)
    if (creating || groupId || spaceGroup || !status?.available || !api.replacementTargets) {
      setTargets([])
      setTargetId("")
      setTargetError(null)
      return
    }
    setTargetError(null)
    try {
      const values = await api.replacementTargets(kind)
      if (!live.current || generation !== targetGeneration.current) return
      if (kind === "dm" && values.length > 1) {
        setTargets([])
        setTargetId("")
        setTargetError("检测到多个私聊绑定，请刷新并核对当前接入。")
        return
      }
      if (kind === "dm" && values.length === 1) {
        const saved = readOperation(createKey)
        if (saved && !canRetryDmBinding(saved.replace, values[0])) {
          localStorage.removeItem(createKey)
          setRetryOperation(null)
        }
      }
      setTargets(values)
      setTargetId((id) =>
        values.some((binding) => binding.id === id)
          ? id
          : kind === "dm" && values.length === 1
            ? values[0].id
            : ""
      )
    } catch (cause) {
      if (live.current && generation === targetGeneration.current)
        setTargetError(botErrorMessage(cause))
    } finally {
      if (live.current && generation === targetGeneration.current) setLoadedTargetsKey(createKey)
    }
  }, [api, groupId, kind, spaceGroup, status?.available, createKey, creating])
  useEffect(() => {
    setTargets([])
    setTargetId("")
    setSwitchNotice(null)
    setRetryOperation(null)
    const operation = readOperation(createKey)
    if (operation) {
      if (operation.selection?.mode === "reuse_bot_thread" || (sourceBindingId &&
        (operation.selection?.mode !== "reconnect" || operation.selection.previousBindingId !== sourceBindingId || operation.replace))) {
        localStorage.removeItem(createKey)
      } else {
        setRetryOperation(operation)
        setGroupStart(groupStartDraft(operation.selection))
      }
    }
  }, [createKey, sourceBindingId])
  useEffect(() => { void loadTargets() }, [loadTargets])
  async function copyInstruction(binding: BotImBinding) {
    if (binding.state !== "pending" || binding.localError || !binding.instruction) return
    const request = { id: binding.id, version: binding.version, state: "copying" as const }
    setCopyFeedback(request)
    let state: "copied" | "failed"
    try {
      await navigator.clipboard.writeText(binding.instruction)
      state = "copied"
    } catch {
      state = "failed"
    }
    if (live.current) {
      setCopyFeedback(current => current === request ? { ...request, state } : current)
      setShowCopyCheck(state === "copied")
    }
  }
  const create = (restore?: string) =>
    action(async () => {
      if (groupId && (!status?.available || groupBinding?.state !== "revoked" || restore !== sourceBindingId)) return
      if (!restore && (needsImport || awaitingRecent)) return
      // Freeze exactly the route the user saw. A new DM without a target must
      // never silently revoke a route that appeared after the dialog loaded.
      const operationKind = restore ? "group" : kind
      const operationKey = restore && !groupKey ? `bot-im-create:${client.hostId}:${status?.scope ?? "default"}:${bot.id}:group` : createKey
      const replacement = !restore ? target : undefined
      if (restore) setKind("group")
      const groupSelection: BotGroupContextSelection | undefined = restore
        ? { mode: "reconnect", previousBindingId: restore }
        : projectSelection ?? (operationKind === "group" ? startSelection : undefined)
      const operation = retryOperation ?? {
        operationId: crypto.randomUUID(),
        selection: groupSelection,
        ...(replacement
          ? {
              replace: {
                botId: replacement.botId,
                bindingId: replacement.id,
                version: replacement.version
              },
              label: replacement.label
            }
          : operationKind === "dm" ? { replace: null } : {})
      }
      // Keep the exact replacement across a lost response or dialog reopen.
      localStorage.setItem(operationKey, JSON.stringify(operation))
      setRetryOperation(operation)
      if (operation.selection) setGroupStart(groupStartDraft(operation.selection))
      const binding = await api.create(bot.id, operationKind, operation.operationId,
        operationKind === "dm" ? operation.replace ?? null : operation.replace, operation.selection, groupId, dmGroup)
      if (binding.kind === "dm_conflict") {
        if (readOperation(operationKey)?.operationId === operation.operationId) localStorage.removeItem(operationKey)
        if (!live.current || (status?.scope && connectionScope.current !== status.scope)) return
        setRetryOperation(null)
        setSwitchNotice(api.replacementTargets ? null : binding.message)
        await loadTargets()
        return
      }
      if (status?.scope && connectionScope.current !== status.scope) return
      if (groupKey) localStorage.setItem(groupKey + ":receipt", binding.id)
      localStorage.removeItem(operationKey)
      if (live.current) {
        setRetryOperation(null)
        setGroupStart(groupStartDraft())
        setRecentWorks(undefined)
        setTargets((items) =>
          items.filter(
            (item) => item.id !== (binding.replacedBindingId ?? operation.replace?.bindingId)
          )
        )
        setTargetId("")
        if (binding.replacedBindingId || operation.replace)
          setSwitchNotice(
            operationKind === "dm"
              ? "原私聊绑定已解除。发送下方指令后连接此 Bot，历史消息与任务保留。"
              : "原接入已解除。发送下方指令后完成换绑，原会话记录会保留。"
          )
        // The create receipt can precede the local conversation metadata returned by list().
        // Display the choice confirmed by this operation until that metadata arrives.
        const confirmedMode = operation.selection?.mode
        merge([
          binding.kind === "group" && !binding.contextMode &&
          (confirmedMode === "independent" || confirmedMode === "copy_private_history" || confirmedMode === "copy_tasks")
            ? { ...binding, contextMode: "independent", ...(operation.selection && "workIds" in operation.selection
                ? { copiedWorkCount: operation.selection.workIds.length, copiedPrivateHistory: confirmedMode === "copy_private_history" } : {}) }
            : binding
        ])
        newInstruction.current = binding.instruction ? binding.id : null
        setSelected(binding.id)
        if (!spaceProject) setReceiptId(binding.id)
        await copyInstruction(binding)
        void refresh()
      }
    })
  const activeSpaceBinding = spaceProject && !creating && visibleBindings.find(binding =>
    bindingSection(binding) === "active" && (!spaceGroup ||
      (binding.id !== spaceProject.replaceBindingId && (binding.id === selected || !selected))))
  useEffect(() => {
    if (!spaceProject?.onBound || !activeSpaceBinding || boundCallback.current === activeSpaceBinding.id) return
    boundCallback.current = activeSpaceBinding.id
    void Promise.resolve().then(spaceProject.onBound).catch(cause => {
      if (live.current) {
        setError(botErrorMessage(cause, "无法保存项目招乎接入。"))
        boundCallback.current = null
      }
    })
  }, [activeSpaceBinding, spaceProject])
  const receipt = chosen?.id === receiptId && (!group || (groupBinding && status?.available)) ? chosen : undefined
  useEffect(() => {
    if (!busy && selected && newInstruction.current === selected && copyButton.current) {
      copyButton.current.focus()
      newInstruction.current = null
    }
  }, [busy, selected, chosen?.instruction])
  const sharedGroup = bot.threadContext?.mode === "reuse_bot_thread"
    ? bot.threadContext.groupLabel || "原招乎群"
    : null
  const preparesFiles = kind === "group" && (includeWorkspaceFiles || legacyTaskRetry)
  const sharingNote = mainGroup ? dmNote : !sharedGroup ? "" : bot.threadContext?.connected
    ? `主对话也与「${sharedGroup}」共享。`
    : `主对话保留了与「${sharedGroup}」共享过的记录。`
  const canReplaceGroup = chooseMethod && !creating && targets.length > 0 && !retryOperation && !receipt
  const personal = kind === "dm" && status?.available
    ? target ?? bindings.find(item => item.kind === "dm" && item.state === "active") : undefined
  const personalConnected = personal?.botId === bot.id && bindingSection(personal) === "active"
  const switchProject = personalConnected && personal.spaceProjectId !== spaceProject?.projectId
    ? spaceProject?.projectId ?? personal.spaceProjectId : undefined
  // A lost response may already have retired the previous binding. A retry must
  // describe the original operation, not another Bot returned by a later refresh.
  const replacingDm = kind === "dm" && !personalConnected && (retryOperation ? retryOperation.replace : target)
  const switchGroup = personalConnected && (personal.dmGroup?.id !== dmGroup?.id ||
    personal.dmGroup?.version !== dmGroup?.version)
  const switchLocal = !!switchProject || switchGroup
  const switchFrom = switchLocal ? personal?.label
    : replacingDm ? (retryOperation ? retryOperation.label : target?.label) || "原 Bot" : undefined
  const switchTo = dmGroup && dmConversation ? dmConversation.title : spaceProject ? `${spaceProject.projectName} · ${bot.name}` : bot.name
  let createLabel = retryOperation ? "重试复制接入指令" : target ? "换绑并复制指令" : "复制接入指令"
  if (kind === "group") {
    if (retryOperation?.selection?.mode === "reconnect") createLabel = "重试接入原群"
    else if (retryOperation?.replace) createLabel = "重试换绑"
    else if (!target && groupStart.start === "current") createLabel = "确认并复制接入指令"
  }
  let instructionHint = kind === "dm"
    ? `复制后，用本人账号将指令私发给 ${zhaohuBotMention}。`
    : `复制后，用本人账号在目标群 ${zhaohuBotMention} 并发送指令。`
  if (status && !status.available) instructionHint = status.connected
    ? "启用 Bot 接入后，即可复制指令。"
    : "连接招乎后，即可复制指令。"
  if (needsImport) instructionHint = "请至少选一项要带入的内容。"
  function closePreviousInstruction() {
    if (chosen?.instruction) setSelected(null)
    setSwitchNotice(null)
  }
  function openSimulator(binding?: BotImBinding) {
    if (!status?.simulatorUrl) return
    const page = new URL(status.simulatorUrl)
    if (page.protocol !== "http:" || page.hostname !== "127.0.0.1") return
    const options = new URLSearchParams()
    if (groupBinding?.conversationKey) options.set("room", groupBinding.conversationKey)
    if (binding?.instruction) {
      options.set("kind", binding.kind)
      options.set("command", binding.instruction)
    }
    page.hash = options.toString()
    void window.electron.openExternal(page.href).catch(error => setError(botErrorMessage(error)))
  }
  function bindingInstruction(binding: BotImBinding) {
    if (binding.state !== "pending" || !binding.instruction || binding.localError) return null
    const feedback = copyFeedback?.id === binding.id && copyFeedback.version === binding.version
      ? copyFeedback.state : undefined
    const checked = feedback === "copied" && showCopyCheck
    const confirmed = feedback === "copied" && receiptId === binding.id
    const copyLabel = checked ? "已复制" : "复制绑定指令"
    return (
      <>
        <p>
          {binding.kind === "group"
            ? `在${group ? `「${group.title}」` : "目标招乎群"} ${zhaohuBotMention}，粘贴并发送这条指令。`
            : `在招乎打开与 ${zhaohuBotMention} 的私聊，粘贴并发送这条指令。`}
        </p>
        {status?.simulatorUrl && <button type="button" className="bot-im-connect-link" onClick={() => openSimulator(binding)}>
          在模拟招乎中发送指令 <ArrowUpRight size={14} aria-hidden="true" />
        </button>}
        <div className="bot-im-connect-code">
          <code>{binding.instruction}</code>
          <button
            className="bot-im-connect-icon"
            ref={copyButton}
            aria-label={copyLabel}
            title={copyLabel}
            disabled={busy || feedback === "copying"}
            onClick={() => void copyInstruction(binding)}
          >
            {checked ? (
              <Check size={16} aria-hidden="true" />
            ) : (
              <Copy size={16} aria-hidden="true" />
            )}
          </button>
        </div>
        {feedback === "failed" && <p role="status">未能复制，请选中上方指令手动复制。</p>}
        <div className="bot-im-connect-code-meta">
          <span role="status" className="bot-im-connect-copy-status">
            {(confirmed || checked) && <><Check size={13} aria-hidden="true" />已复制</>}
          </span>
          <span>
            {new Date(binding.expiresAt).toLocaleTimeString(undefined, {
              hour: "2-digit",
              minute: "2-digit"
            })}{" "}
            前有效
          </span>
          <span>发送后将自动更新绑定状态</span>
        </div>
      </>
    )
  }
  function messageLog(binding: BotImBinding) {
    if (binding.state !== "active" && binding.state !== "revoked") return null
    return (
      <details key={binding.id} className="bot-im-connect-history"
        onToggle={event => setExpandedHistoryId(event.currentTarget.open ? binding.id : null)}>
        <summary>
          消息收发记录 <ChevronDown size={14} aria-hidden="true" />
        </summary>
        <div className="bot-im-connect-history-content">
          <p className="bot-im-connect-hint">
            “网关已接收”表示回复已交给网关，实际送达以招乎会话为准。
          </p>
          {historyNotice && (
            <p role="status" className="bot-im-connect-hint">
              {historyNotice}
            </p>
          )}
          {historyCursor && (
            <button
              className="bot-im-connect-link"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  const id = binding.id,
                    page = await api.history(bot.id, id, historyCursor)
                  const window = historyWindow.current
                  if (
                    live.current &&
                    selection.current === id &&
                    window?.id === id &&
                    window.before === historyCursor
                  ) {
                    window.items = [
                      ...new Map(
                        [...window.items, ...page.items].map((entry) => [entry.id, entry])
                      ).values()
                    ]
                    window.before = page.before
                    setEntries(window.items)
                    setHistoryCursor(window.before)
                  }
                })
              }
            >
              更早记录
            </button>
          )}
          {entries.length === 0 && !historyNotice && (
            <p className="bot-im-connect-hint">
              {historyWindow.current?.id === binding.id ? "暂无消息收发记录。"
                : status?.available ? "正在读取消息…" : "连接招乎后可查看消息收发记录。"}
            </p>
          )}
          {[...entries]
            .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
            .map((entry) => (
              <article key={entry.id} className="bot-im-connect-record">
                <header>
                  <span>{entry.fromApp ? "我 · App" : entry.kind === "bot" ? bot.name : "IM 消息"}</span>
                  <span>{entry.mentionError ?? states[entry.state] ?? entry.state}</span>
                </header>
                <p><ImMentionLabels labels={entry.mentionLabels} />{entry.text}</p>
                {entry.workId && (
                  <button
                    className="bot-im-connect-link"
                    onClick={() => {
                      onOpenWork(entry.workId!)
                      onClose()
                    }}
                  >
                    打开独立任务 <ArrowUpRight size={14} aria-hidden="true" />
                  </button>
                )}
              </article>
            ))}
        </div>
      </details>
    )
  }
  const openMain = onOpenMain && (() => {
    onOpenMain()
    onClose()
  })
  const openGroup = (id: string) => action(async () => {
    if (!onOpenConversation) return
    await onOpenConversation(id)
    onClose()
  })
  const projectDialogLayer = spaceProject ? "z-[70]" : undefined
  const showMembers = group && !spaceProject && !group.spaceProjectId && group.contextMode !== "reuse_bot_thread" &&
    group.state === "active" && groupBinding?.state !== "revoked" && group.bindingVersion !== undefined &&
    !bot.archived && !bot.deleting && !!api.searchGroupMembers
  const connection = group && <>
    {status?.simulatorUrl && <button type="button" className="bot-im-connect-link" onClick={() => openSimulator()}>
      打开模拟招乎 <ArrowUpRight size={14} aria-hidden="true" />
    </button>}
    <BotImGroupConnection group={group} bot={bot} status={status} onPersonal={onPersonal}
      saveMode={api.setPublicationMode && (mode => api.setPublicationMode!(bot.id, group.id, mode))}
      binding={groupBinding} busy={busy} refreshing={refreshing} waitingReceipt={!!receiptId && !!groupBinding && !!status?.available}
      onRefresh={refresh} onSettings={onOpenSettings && (() => { onClose(); onOpenSettings() })}
      onDisconnect={binding => action(async () => {
        const revoked = await api.revoke(bot.id, binding.id, binding.version, group.id)
        if (live.current) setGroupBinding(revoked)
      })}
      onReconnect={() => create(group.bindingId)} />
  </>
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !(creating && busy)) onClose()
      }}
    >
      <DialogContent
        data-bot-settings
        onEscapeKeyDown={handleDirectoryEscape}
        className={cn("bot-im-connect", projectDialogLayer)}
        overlayClassName={projectDialogLayer}
        data-group-connection={group ? "" : undefined}
        data-group-receipt={receipt || created ? "" : undefined}
        data-group-creation={creating && !created ? "" : undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          titleRef.current?.focus()
        }}
      >
        {created ? <ZhaohuGroupResult outcome={created} busy={busy} error={error}
          backLabel={created.result.status === "failed" ? "返回修改"
            : projectCreation && created.result.status === "connected" ? projectCreation.backLabel ?? "返回项目会话" : undefined}
          onOpen={onOpenConversation && created.result.bindingId ? () => void openGroup(created.result.bindingId!) : undefined}
          onBack={() => {
            if (projectCreation && created.result.status === "connected") {
              onClose()
              return
            }
            setCreated(undefined)
            setError(null)
            if (created.result.status !== "failed") {
              setNewGroup(false)
              resetCreation()
              setGroupStart(groupStartDraft())
              setRecentWorks(undefined)
            }
            void refresh()
            requestAnimationFrame(() => titleRef.current?.focus())
          }}
        /> : receipt ? <BotImBindingReceipt binding={receipt} botName={bot.name} group={group}
          instruction={bindingInstruction(receipt)} switchNotice={switchNotice} offline={status?.available === false}
          error={error} busy={busy} refreshing={refreshing} onRefresh={refresh}
          sharingNote={dmConversation ? dmNote : sharingNote}
          onOpen={receipt.kind === "dm" ? openMain : onOpenConversation && (() => void openGroup(receipt.id))}
          onSettings={onOpenSettings && (() => { onClose(); onOpenSettings() })}
          onBack={() => {
            if (groupKey) localStorage.removeItem(groupKey + ":receipt")
            setCopyFeedback(null)
            setReceiptId(null)
            setSelected(!group && receipt.localError ? receipt.id : null)
            if (receipt.kind === "dm") void loadTargets()
            setSwitchNotice(null)
            setError(null)
            requestAnimationFrame(() => titleRef.current?.focus())
          }} /> : <>
        <header className="bot-im-connect-header">
          <DialogTitle ref={titleRef} tabIndex={-1}>
            {projectCreation && spaceProject
              ? <span className="flex items-baseline gap-2">
                  <span className="shrink-0">{spaceProject.replaceBindingId ? "换绑招乎群" : "接入招乎群"}</span>
                  <span className="truncate text-[13px] font-normal text-muted-foreground" title={spaceProject.projectName}>
                    {spaceProject.projectName}
                  </span>
                </span>
              : spaceProject
                ? spaceGroup
                  ? spaceProject.replaceBindingId ? `换绑项目「${spaceProject.projectName}」的招乎群`
                    : `为项目「${spaceProject.projectName}」接入招乎群`
                  : `为项目「${spaceProject.projectName}」接入本人招乎私聊`
                : dmConversation ? <span className="flex min-w-0 items-baseline gap-2">
                    <span className="shrink-0">招乎私聊</span>
                    <span className="truncate text-[13px] font-normal text-muted-foreground" title={dmConversation.title}>{dmConversation.title}</span>
                  </span> : group ? <span className="flex items-baseline gap-2">
                    <span className="shrink-0">招乎群设置</span>
                    <span className="truncate text-[13px] font-normal text-muted-foreground" title={group.title}>{group.title}</span>
                  </span> : `将「${bot.name}」接入招乎`}
          </DialogTitle>
          <DialogDescription className="sr-only">
            {projectCreation ? "为当前项目会话接入已有招乎群，或创建新群。"
              : spaceProject
                ? spaceGroup ? "为当前项目生成招乎群绑定指令。" : "为当前项目接入本人招乎私聊。"
                : group ? "管理 Bot 与本群的招乎连接及成员角色。" : "选择接入本人私聊、已有群聊或新建招乎群。"}
          </DialogDescription>
        </header>
        <div className="bot-im-connect-body">
          {group && (showMembers
            ? <Tabs defaultValue="connection" key={JSON.stringify([group.id, group.bindingVersion, status?.accountScope, status?.scope])}>
                <TabsList aria-label="招乎群设置" className="mb-3 h-10 w-full bg-foreground/5">
                  <TabsTrigger value="connection" className="h-full flex-1">连接设置</TabsTrigger>
                  <TabsTrigger value="members" className="h-full flex-1">群成员</TabsTrigger>
                </TabsList>
                <TabsContent value="connection" className="mt-0">{connection}</TabsContent>
                <TabsContent value="members" className="mt-0">
                  {group.connected && groupBinding?.state === "active" && status?.available &&
                    groupBinding.id === group.bindingId && groupBinding.version === group.bindingVersion
                    ? <BotImGroupMembers client={client} bindingId={group.id} bindingVersion={groupBinding.version} />
                    : <p role="status" className="py-8 text-center text-muted-foreground">
                        {groupBinding === null ? "请切回接入本群的招乎账号。" : refreshing ? "正在检查连接…" : "请在连接设置中确认本群连接后重试。"}
                      </p>}
                </TabsContent>
              </Tabs>
            : connection)}
          {!group && <div className="bot-im-connect-status" data-online={Boolean(status?.available)} aria-live="polite">
            <span className="bot-im-connect-dot" data-online={Boolean(status?.available)} />
            <div className="bot-im-connect-status-copy">
              <strong>
                {status === null
                  ? "正在检查连接…"
                  : status.available
                    ? (status.simulatorUrl ? "已连接本地模拟招乎" : "招乎服务已连接")
                    : status.connected
                      ? "需要启用 Bot 接入"
                      : "尚未连接招乎"}
              </strong>
              {status?.simulatorUrl && <button type="button" className="bot-im-connect-link" onClick={() => openSimulator()}>
                打开模拟招乎 <ArrowUpRight size={14} aria-hidden="true" />
              </button>}
              {!status?.available && status !== null && (
                <p>
                  {status.connected
                    ? "当前网关尚未开启 Bot 接入，请升级并启用后重试。"
                    : "前往「机器人管理」，登录并连接招乎。"}
                </p>
              )}
              {status !== null && !status.available && onOpenSettings && (
                <button
                  className="bot-im-connect-link"
                  onClick={() => {
                    onOpenSettings()
                    onClose()
                  }}
                >
                  去设置 <ArrowUpRight size={13} aria-hidden="true" />
                </button>
              )}
            </div>
            <button
              className="bot-im-connect-icon"
              aria-label="刷新"
              title="刷新连接状态"
              disabled={busy || refreshing}
              onClick={() => {
                void refresh()
                void loadTargets()
              }}
            >
              <RefreshCw
                size={15}
                className={refreshing ? "animate-spin" : undefined}
                aria-hidden="true"
              />
            </button>
          </div>}

          {!group && <section className="bot-im-connect-setup" aria-label="新增招乎接入">
            {dmConversation ? <p className="bot-im-connect-channel-note">{dmNote}</p> : spaceProject ? (
              <p className="bot-im-connect-channel-note">
                {creating
                  ? spaceProject.replaceBindingId
                    ? "新群接入当前项目会话后，原群将解除接入。项目记忆与看板任务保留。"
                    : "新群将接入当前项目会话，不带入 Bot 私聊记录。"
                  : spaceGroup
                    ? "接入后，招乎群消息会进入当前项目对话。换绑不影响项目记忆与看板任务。"
                    : <>私聊消息会进入当前项目对话，与 Bot 页面的对话不互通。{syncGroup ? dmNote : "开启招乎群的「同步工作交流」后，私聊消息、附件和回复也会发到群里。"}</>}
              </p>
            ) : (
              <fieldset className="bot-im-connect-field">
                <legend className="sr-only">接入位置</legend>
                <div className="bot-im-connect-choices">
                  {(["dm", "group"] as const).map((value) => (
                    <label key={value} className="bot-im-connect-choice">
                      <input
                        type="radio"
                        name={`${formId}-kind`}
                        value={value}
                        checked={kind === value}
                        disabled={busy}
                        onChange={() => {
                          closePreviousInstruction()
                          setGroupStart(groupStartDraft())
                          setRecentWorks(undefined)
                          setKind(value)
                        }}
                      />
                      {value === "dm" ? <MessageCircle size={16} aria-hidden="true" /> : <Users size={16} aria-hidden="true" />}
                      {value === "dm" ? "本人私聊" : "招乎群聊"}
                    </label>
                  ))}
                </div>
                {kind === "dm" && (
                  <p className="bot-im-connect-channel-note">
                    {!mainGroup && "招乎私聊与 App 主对话共用聊天记录和任务。"}{sharingNote}
                  </p>
                )}
              </fieldset>
            )}
            {chooseMethod && (
              <ZhaohuGroupMethod create={creating} disabled={busy || !!retryOperation}
                onChange={next => {
                  setSelected(null)
                  setSwitchNotice(null)
                  setError(null)
                  setNewGroup(next)
                }} />
            )}
            {creating && <fieldset className="bot-im-connect-field bot-im-create-name" disabled={busy}>
              <ZhaohuGroupName draft={creation} />
              <div className="mt-4"><ZhaohuGroupMembers invitees={invitees} disabled={busy} /></div>
            </fieldset>}
            {kind === "group" && !spaceGroup && (
              retryOperation?.selection?.mode === "reconnect" ? (
                <p className="bot-im-connect-hint">重新接入原群后，可以接着上次的群对话聊。</p>
              ) : (
                <BotGroupChatStart key={draftKey + bot.threadId} {...picker} disabled={busy || !!retryOperation}
                  onChange={next => { closePreviousInstruction(); setGroupStart(next) }} />
              )
            )}
            {creating ? (
              <>
                {needsImport && <p role="alert" className="bot-im-connect-error">请至少选一项要带入的内容。</p>}
                {creationBlock && <p role="status" className="bot-im-connect-hint">{creationBlock}</p>}
              </>
            ) : <>
            {kind === "group" && retryOperation?.replace && (
              <p className="bot-im-connect-hint">上次操作尚未完成，重试会继续处理。</p>
            )}
            {targetError && (
              <p role="alert" className="bot-im-connect-error">
                {targetError}
              </p>
            )}
            {switchNotice && (
              <p role="status" className="bot-im-connect-hint">
                {switchNotice}
              </p>
            )}
            {kind === "group" && target && (
              <p className="bot-im-connect-hint">将解除「{target.peerLabel ?? target.label}」的原接入，群里的历史记录会保留。</p>
            )}
            {switchFrom ? (
              <section className="bot-im-dm-switch" aria-label="切换招乎私聊">
                <h3><ArrowRightLeft size={16} aria-hidden="true" />切换招乎私聊</h3>
                <dl className="bot-im-receipt-summary">
                  <div><dt>{retryOperation ? "原绑定" : "当前绑定"}</dt>
                    <dd>{!retryOperation && personal?.spaceProjectId ? "项目 · " : personal?.dmGroup ? "招乎群 · " : ""}{switchFrom}</dd></div>
                  <div><dt>切换至</dt><dd>{spaceProject ? "项目 · " : dmGroup ? "招乎群 · " : ""}{switchTo}</dd></div>
                </dl>
                <div id={formId + "-switch-note"} role="status" className="bot-im-dm-switch-note">
                  {switchLocal
                    ? <p>确认后，后续私聊消息将直接进入目标会话，无需重新发送绑定指令。</p>
                    : <>
                        <p><strong>{retryOperation ? "上次切换结果未确认，原绑定可能已解除。"
                          : "新指令生成后，原私聊绑定会立即解除。"}</strong></p>
                        <p>请将新指令私发给 {zhaohuBotMention} 完成接入。未发送或指令过期，原绑定也不会自动恢复。</p>
                      </>}
                  <p>聊天记录和任务保留在原会话，群聊接入不受影响。</p>
                </div>
                <footer className="bot-im-receipt-actions">
                  <button type="button" className={button} disabled={busy} onClick={onClose}>
                    {retryOperation ? "关闭" : "取消"}
                  </button>
                  <button type="button" className={`${button} bot-im-connect-primary`}
                    aria-describedby={formId + "-switch-note"}
                    disabled={busy || targetLoading || !!targetError || !status?.available || bot.archived ||
                      !!bot.deleting || (switchLocal && !api.movePersonal && (switchGroup || !client.projectConfig))}
                    onClick={() => switchLocal ? action(async () => {
                      if (api.movePersonal) {
                        const { id, version, botId, spaceProjectId, dmGroup: previous } = personal!
                        await api.movePersonal({ id, version, botId, spaceProjectId, dmGroup: previous }, dmGroup, spaceProject?.projectId)
                      } else if (switchProject && !switchGroup) {
                        await client.projectConfig!.setSpaceImDmSync(switchProject, !!spaceProject)
                      }
                      if (spaceProject?.onBound) await spaceProject.onBound()
                      else onClose()
                    }) : create()}>
                    {switchLocal ? "确认切换" : retryOperation ? "重试复制接入指令" : "确认切换并复制指令"}
                  </button>
                </footer>
              </section>
            ) : personalConnected ? (<>
              <div className="bot-im-connect-create">
                <p role="status">本人私聊已接入{spaceProject ? "当前项目" : dmGroup ? "当前群专属会话" : "当前 Bot 主对话"}。</p>
                {openMain && <button type="button" className={button} disabled={busy} onClick={openMain}>
                  打开主对话 <ArrowRight size={15} aria-hidden="true" />
                </button>}
              </div>
              <p className="bot-im-connect-hint">私聊接收 Bot 回复、任务进展和交付文件。你在 App 发送的文字和附件不会转发到私聊。</p>
            </>) : <div className="bot-im-connect-create">
              <p aria-live="polite">
                {bot.archived
                  ? "恢复此 Bot 后，可新增接入。"
                  : instructionHint}
              </p>
              <button
                className={`${button} bot-im-connect-primary`}
                disabled={
                  busy ||
                  needsImport || awaitingRecent ||
                  targetLoading ||
                  Boolean(targetError) ||
                  !status?.available ||
                  bot.archived
                }
                onClick={() => void create()}
              >
                {busy && preparesFiles ? "正在准备绑定指令…" : createLabel}
                <ArrowRight size={15} aria-hidden="true" />
              </button>
            </div>}
            {retryOperation && (
              <button
                className="bot-im-connect-link"
                disabled={busy}
                onClick={() => {
                  localStorage.removeItem(createKey)
                  setRetryOperation(null)
                  setGroupStart(groupStartDraft())
                  setRecentWorks(undefined)
                  setError(null)
                  void loadTargets()
                }}
              >
                重新选择接入
              </button>
            )}
            </>}
          </section>}
          {error && (
            <p role="alert" className="bot-im-connect-error">
              {error}
            </p>
          )}

          {canReplaceGroup && (
            <details className="bot-im-connect-replacement bot-im-replace-group">
              <summary>更换已接入群的 Bot <ChevronDown size={14} /></summary>
              <label>
                <span>选择群聊</span>
                <select aria-label="换绑目标" value={targetId} disabled={busy || targetLoading}
                  onChange={event => { closePreviousInstruction(); setTargetId(event.target.value) }}>
                  <option value="">接入新的群聊</option>
                  {targets.map(binding => <option key={binding.id} value={binding.id}>
                    {binding.peerLabel ?? "群聊"} · {binding.label}
                  </option>)}
                </select>
              </label>
            </details>
          )}
          {!group && !creating && (visibleBindings.length > 0 || cursor) && (
            <div className="bot-im-connect-bindings">
              <BindingSections bindings={visibleBindings} partial={!!cursor}
                currentLabel={switchFrom ? (spaceProject ? "目标项目的私聊接入" : "目标 Bot 的接入") : undefined}
                onCollapseHistory={() => {
                  if (chosenSection === "history") setSelected(null)
                }}>
              {binding => {
                const expanded = selected === binding.id
                const failed = bindingSection(binding) === "failed"
                const name = binding.peerLabel ?? (binding.kind === "dm" ? "本人私聊" : "招乎群")
                const previousGroup = binding.kind === "group" && binding.state === "revoked" && !!binding.conversationKey
                return (
                  <div key={binding.id} className="bot-im-connect-binding" data-selected={expanded}>
                    <div className="bot-im-connect-binding-row">
                      <button
                        className="bot-im-connect-binding-select"
                        aria-expanded={expanded}
                        onClick={() => setSelected(expanded ? null : binding.id)}
                      >
                        <span className="bot-im-connect-binding-icon">
                          {binding.kind === "dm" ? (
                            <MessageCircle size={17} aria-hidden="true" />
                          ) : (
                            <Users size={17} aria-hidden="true" />
                          )}
                        </span>
                        <span className="bot-im-connect-binding-name">
                          <strong title={name}>{name}</strong>
                          <time dateTime={binding.createdAt}>
                            {new Date(binding.createdAt).toLocaleString(undefined, {
                              month: "short",
                              day: "numeric",
                              hour: "2-digit",
                              minute: "2-digit"
                            })}
                          </time>
                        </span>
                        <span className="bot-im-connect-binding-state" data-state={failed ? "error" : binding.state}>
                          {failed ? "接入未完成" : bindingLabels[binding.state]}
                        </span>
                        <ChevronDown
                          size={14}
                          className="bot-im-connect-chevron"
                          aria-hidden="true"
                        />
                      </button>
                      {["revoked", "expired"].includes(binding.state) && (
                        <button
                          className="bot-im-connect-revoke"
                          disabled={busy || !status?.available}
                          title="从本机接入列表删除，保留会话和任务历史"
                          aria-label={`删除${name}接入记录`}
                          onClick={() =>
                            void action(async () => {
                              await api.remove(bot.id, binding.id)
                              removedBindings.current.add(binding.id)
                              if (live.current) {
                                setBindings((old) => old.filter((item) => item.id !== binding.id))
                                if (selection.current === binding.id) {
                                  selection.current = null
                                  setSelected(null)
                                }
                              }
                            })
                          }
                        >
                          删除
                        </button>
                      )}
                      {["pending", "active"].includes(binding.state) && (!spaceGroup || binding.state === "pending") && (
                        <button
                          className="bot-im-connect-revoke"
                          disabled={busy || !status?.available}
                          onClick={() =>
                            void action(async () => {
                              const value = await api.revoke(bot.id, binding.id, binding.version)
                              if (live.current) {
                                merge([value])
                                if (binding.kind === "dm") void loadTargets()
                              }
                            })
                          }
                        >
                          {binding.kind === "group" && binding.state === "active" ? "解除本群接入" : "撤销"}
                        </button>
                      )}
                    </div>
                    {expanded && (
                      <div className="bot-im-connect-binding-detail">
                        {binding.kind === "group" && binding.contextMode && !binding.localError && ["pending","active"].includes(binding.state) && (
                          <p>{binding.copiedWorkCount !== undefined
                            ? (binding.state === "pending" ? "本次带入 " : "已带入 ") +
                              importSummary(binding.copiedPrivateHistory ?? true, binding.copiedWorkCount, false) + "。"
                            : binding.contextMode === "connect_current" ? "已接到当前 Bot 对话" : binding.contextMode === "reuse_bot_thread" ? "旧版共享对话" : "群专属对话"}</p>
                        )}
                        {binding.copiedWorkspaceFileCount !== undefined && (binding.copiedWorkspaceFileCount > 0 || !binding.copiedWorkCount) && !binding.localError &&
                          (binding.state === "pending" || binding.state === "active") && (
                            <p>{binding.copiedWorkspaceFileCount === 0
                              ? "私聊工作空间里没有可带入的文件。"
                              : binding.state === "pending"
                                ? `已准备 ${binding.copiedWorkspaceFileCount} 个工作空间文件，接入后可在群里使用。`
                                : `已将 ${binding.copiedWorkspaceFileCount} 个工作空间文件复制到群的「带入的文件」文件夹。`}</p>
                          )}
                        {bindingInstruction(binding)}
                        {failed && (
                          <p role="alert" className="bot-im-connect-error">
                            {binding.localError} {spaceGroup ? "请刷新接入状态后重试。" : "可撤销此接入后重新绑定。"}
                          </p>
                        )}
                        {binding.kind === "dm" &&
                          binding.state === "active" &&
                          !binding.localError && !binding.spaceProjectId && !binding.dmGroup && (
                            <div className="bot-im-connect-binding-action">
                              <p>已接入 App 主对话。{sharingNote}</p>
                              {openMain && (
                                <button className="bot-im-connect-link" onClick={openMain}>
                                  打开主对话 <ArrowUpRight size={14} aria-hidden="true" />
                                </button>
                              )}
                            </div>
                          )}
                        {binding.kind === "group" &&
                          (binding.state === "active" || previousGroup) && !binding.localError &&
                          onOpenConversation && (
                            <button
                              className="bot-im-connect-link"
                              disabled={busy}
                              onClick={() => void openGroup(binding.id)}
                            >
                              打开群对话 <ArrowUpRight size={14} aria-hidden="true" />
                            </button>
                          )}
                        {!spaceProject && previousGroup && !(usesBotMainThread(binding.contextMode) && shared) && <button type="button"
                          className="bot-im-connect-link" disabled={busy || !status?.available || !!retryOperation}
                          onClick={()=>void create(binding.id)}>{usesBotMainThread(binding.contextMode) ? "将当前 Bot 对话接回本群" : "重新接入此群并继续原会话"}</button>}
                        {binding.state === "expired" && <p>这条指令已过期，可以重新生成。</p>}
                        {binding.state === "revoked" && <p>{binding.conversationKey
                          ? "已停止接收新消息，已有记录仍可查看。" : "这条接入指令已撤销。"}</p>}
                        {messageLog(binding)}
                      </div>
                    )}
                  </div>
                )
              }}
              </BindingSections>
              {cursor && (
                <button
                  className="bot-im-connect-link"
                  disabled={busy}
                  onClick={() =>
                    void action(async () => {
                      const page = await api.list(bot.id, cursor)
                      if (live.current) {
                        loadedBindingPages.current = true
                        merge(page.items)
                        setCursor(page.before)
                      }
                    })
                  }
                >
                  加载更多接入记录 <ChevronDown size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          {!group && !creating && <details className="bot-im-connect-help">
            <summary>
              接入说明 <ChevronDown size={14} aria-hidden="true" />
            </summary>
            <div>
              <p>每个招乎私聊或群聊同时只能连接一个 Bot。换绑后，以前的消息和任务保留在原对话。</p>
              <p>接入后，私聊和群聊都能请 Bot 在本机处理任务。群聊可以使用 Bot 共享记忆和本群记忆。</p>
            </div>
          </details>}
        </div>
        {creating && (
          <ZhaohuGroupFooter
            compact
            expectedAccountScope={status?.accountScope}
            api={api}
            projectConfig={projectCreation ? client.projectConfig : undefined}
            draft={creation}
            busy={busy}
            onBusy={setBusy}
            onCancel={onClose}
            key={status?.groupCreationUnavailableReason ?? String(status?.groupCreation)}
            disabled={!!creationBlock || invitees.invalid || needsImport || awaitingRecent}
            input={{ botId: bot.id, expectedScope: status?.scope ?? "", selection: projectSelection ?? startSelection,
              ...(projectCreation?.threadId ? { expectedProjectThreadId: projectCreation.threadId } : {}), ...invitees.input }}
            onResult={outcome => {
              if (!live.current || connectionScope.current !== status?.scope) return
              setError(null)
              setCreated(outcome)
              if (outcome.result.status === "connected") projectCreation?.onConnected()
              void refresh()
            }}
          />
        )}
        </>}
      </DialogContent>
    </Dialog>
  )
}
