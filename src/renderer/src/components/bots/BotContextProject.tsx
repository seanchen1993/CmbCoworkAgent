import { useEffect, useState } from "react"
import { Folder } from "lucide-react"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import { BotDetailRow } from "./BotDetailsPane"

type Project = { id: string; name: string }
const loading = new WeakMap<BotClient, Map<string, Promise<Project[]>>>()
function projects(client: BotClient, botId: string, group = false) {
  let requests = loading.get(client)
  if (!requests) {
    requests = new Map()
    loading.set(client, requests)
  }
  const key = JSON.stringify([botId, group])
  const running = requests.get(key)
  if (running) return running
  const pending = (
    client.features?.projects(botId, undefined, group) ?? Promise.resolve([])
  ).finally(() => requests.delete(key))
  requests.set(key, pending)
  return pending
}
export function BotProjectName({
  client,
  botId,
  id,
  group = false
}: {
  client: BotClient
  botId: string
  id: string
  group?: boolean
}) {
  const [project, setProject] = useState<Project>()
  useEffect(() => {
    let current = true
    void projects(client, botId, group)
      .then((items) => {
        if (current) setProject(items.find((item) => item.id === id) ?? { id, name: "项目不可用" })
      })
      .catch(() => {
        if (current) setProject({ id, name: "项目状态待核实" })
      })
    return () => {
      current = false
    }
  }, [client, botId, id, group])
  return <>{project?.id === id ? project.name : "正在读取项目…"}</>
}
export function BotContextBanner({ client, bot }: { client: BotClient; bot: BotDefinition }) {
  const context = bot.threadContext
  const [separating, setSeparating] = useState(false)
  const [error, setError] = useState("")
  if (!context || (!context.projectId && context.mode !== "reuse_bot_thread")) return null
  return (
    <div className="bot-context-banner">
      {context.mode === "reuse_bot_thread" && (
        <span>
          主对话与「{context.groupLabel}」共享{context.connected ? "" : " · 群连接已断开"}
        </span>
      )}
      {context.mode === "reuse_bot_thread" && context.groupScopeId && client.im?.separateShared && (
        <button className="bot-im-connect-link" disabled={separating} onClick={async () => {
          setSeparating(true)
          setError("")
          try { await client.im!.separateShared!(bot.id, context.groupScopeId!) }
          catch (cause) { setError(cause instanceof Error ? cause.message : "请稍后重试。") }
          finally { setSeparating(false) }
        }}>切换为独立群聊</button>
      )}
      {error && <span role="alert">{error}</span>}
      {context.projectId && (
        <span className="bot-context-tag">
          <Folder size={12} aria-hidden="true" />
          <BotProjectName
            client={client}
            botId={bot.id}
            id={context.projectId}
            group={!!context.groupScopeId}
          />
        </span>
      )}
    </div>
  )
}
export function BotProjectSelect({
  client,
  bot,
  value,
  change,
  disabled,
  group = false
}: {
  client: BotClient
  bot: BotDefinition
  value: string | null
  change(id: string | null): void
  disabled?: boolean
  group?: boolean
}) {
  const [items, setItems] = useState<Project[]>([])
  const [error, setError] = useState("")
  useEffect(() => {
    let current = true
    void projects(client, bot.id, group)
      .then((list) => {
        if (current) {
          setItems(list)
          setError("")
        }
      })
      .catch(() => {
        if (current) setError("暂时无法读取项目列表")
      })
    return () => {
      current = false
    }
  }, [client, bot.id, group])
  return (
    <label className="bot-context-project">
      关联项目
      <select
        aria-label="关联项目"
        value={value ?? ""}
        onChange={(e) => change(e.target.value || null)}
        disabled={disabled}
      >
        <option value="">暂不关联</option>
        {value && !items.some((p) => p.id === value) && (
          <option value={value}>{value} · 待核实</option>
        )}
        {items.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
      {error && <small role="alert">{error}</small>}
    </label>
  )
}
export function BotContextProject({
  client,
  bot,
  conversation
}: {
  client: BotClient
  bot: BotDefinition
  conversation?: import("../../../../shared/bots/im-channel").BotImConversation
}) {
  const independent = !!conversation && conversation.threadId !== bot.threadId
  const restricted = !!conversation || !!bot.threadContext?.groupScopeId
  const currentProject = independent ? conversation.projectId : bot.threadContext?.projectId
  const [open, setOpen] = useState(false),
    [id, setId] = useState<string | null>(null)
  const [saving, setSaving] = useState(false),
    [error, setError] = useState("")
  if (!client.changeThreadProject) return null
  if (!open)
    return (
      <BotDetailRow
        label="关联项目"
        icon={<Folder size={16} />}
        trailing={
          <span className="bot-context-current">
            {currentProject ? (
              <BotProjectName
                client={client}
                botId={bot.id}
                id={currentProject}
                group={restricted}
              />
            ) : (
              "未关联"
            )}{" "}
            ›
          </span>
        }
        onClick={() => {
          setId(currentProject ?? null)
          setError("")
          setOpen(true)
        }}
      />
    )
  return (
    <div className="bot-context-editor">
      <BotProjectSelect
        client={client}
        bot={bot}
        value={id}
        change={setId}
        disabled={saving}
        group={restricted}
      />
      <p>
        {independent
          ? "本群接下来的聊天和新任务会使用这个项目。"
          : bot.threadContext?.mode === "reuse_bot_thread"
            ? "主对话和共享这段对话的群会一起使用这个项目。"
            : "主对话接下来的聊天和新任务会使用这个项目。"}
        已有任务保留原项目。
      </p>
      {error && <p role="alert">{error}</p>}
      <div className="bot-context-actions">
        <button disabled={saving} onClick={() => setOpen(false)}>
          取消
        </button>
        <button
          disabled={saving}
          onClick={async () => {
            setSaving(true)
            setError("")
            try {
              await client.changeThreadProject!(bot.id, bot.version, id, conversation?.threadId)
              setOpen(false)
            } catch (e) {
              setError(e instanceof Error ? e.message : "保存失败，请重试。")
            } finally {
              setSaving(false)
            }
          }}
        >
          保存
        </button>
      </div>
    </div>
  )
}
