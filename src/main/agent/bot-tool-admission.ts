// Only the Bot adapter issues these capabilities. A model-supplied name, a tool
// with the same name from another provider, or a copied schema confers none.
export const BOT_BROWSER_ACTIONS = [
  "observe", "navigate", "click", "fill", "press", "scroll", "screenshot", "close",
  "upload", "dialog", "request_help", "hover", "drag", "select", "fill_form",
  "wait", "evaluate", "read_page", "read_wps_document", "back"
] as const

const browserActions = new Set<string>(BOT_BROWSER_ACTIONS)
type Args = Record<string, unknown>
type Policy = {
  // Foreground accounting is separate from file access and tool authorization.
  coordination: boolean
  resource: "host" | "browser" | "workspace"
  // Only effects on the same object in this run need ordering across async hooks.
  sequence?: (args: Args) => string | undefined
}

const host: Policy = { coordination: true, resource: "host" }
const result: Policy = { coordination: false, resource: "host" }
const delivery: Policy = { coordination: false, resource: "workspace", sequence: () => "delivery" }
const key = (id: unknown) => typeof id === "string" ? id.trim() : ""
const work: Policy = { ...host, sequence: a => "work:" + key(a.workId) }
const thread: Policy = {
  ...host,
  sequence: a => "thread:" + key((a.conversation as Args | undefined)?.threadId)
}
const progress: Policy = { ...result, sequence: () => "current-work" }
const memory: Policy = { ...host, sequence: () => "memory" }
const review: Policy = { ...result, sequence: () => "review" }
const mentions: Policy = { ...host, sequence: () => "reply-mentions" }
const profile: Policy = { ...host, sequence: () => "profile" }

// This is the complete registry of tools assembled by the Bot host, including
// legacy tools retained for in-flight requests. Unknown tools stay exclusive.
const policies = {
  bot_work_list: host,
  bot_work_read: host,
  bot_work_search: host,
  bot_work_projects: host,
  bot_work_create: { ...host, sequence: a => key(a.requestKey) ? "create:" + key(a.requestKey) : undefined },
  bot_work_send: work,
  bot_work_continue: work,
  bot_work_complete: work,
  bot_work_rename: work,
  bot_work_stop: work,
  bot_work_delete: work,
  bot_work_unlink: work,
  bot_thread_read: host,
  bot_thread_list: host,
  bot_thread_link: thread,
  bot_thread_delete: thread,
  bot_thread_rename: thread,
  bot_group_chat_history: host,
  bot_feature_list: host,
  bot_feature_read: host,
  // A project can be implicit for the same feature. Do not split aliases.
  bot_feature_update: { ...host, sequence: a => "feature:" + key(a.slug) },
  // Skill routes all share the one admitted user request and its receipt key.
  bot_skill_dispatch: { ...host, sequence: () => "skill-dispatch" },
  bot_list_groups: host,
  bot_list_peers: host,
  // Names and IDs can identify the same peer. Serialize dispatch only, never the peer run.
  bot_delegate: { ...host, sequence: () => "peer-dispatch" },
  bot_schedule: {
    ...host,
    sequence: a => a.action === "save" || a.action === "remove"
      ? key(a.id) ? "schedule:" + key(a.id) : "new-schedule:" + key(a.requestKey)
      : undefined
  },
  bot_send_message: { ...host, sequence: a => "send:" + key(a.groupId) },
  bot_search_group_members: mentions,
  bot_set_reply_mentions: mentions,
  bot_react_to_message: { ...host, sequence: () => "reaction" },
  bot_update_profile: profile,
  bot_create_teammate: profile,
  bot_update_teammate: profile,
  bot_memory_search: host,
  bot_memory_list: host,
  bot_memory_get: host,
  bot_remember: memory,
  bot_forget: memory,
  bot_work_input: result,
  bot_work_set_followup: progress,
  bot_work_update: progress,
  bot_work_comment_add: progress,
  bot_work_report_outcome: progress,
  bot_work_keep_service: progress,
  // Source-bound, immutable evidence. The readers still validate access.
  bot_read_group_attachment: result,
  // Reading evidence can establish a service reference for the next effect.
  bot_work_result_read: review,
  bot_work_result_select_files: review,
  bot_work_result_keep_service: review,
  bot_work_result_continue: review,
  // One turn owns one set of delivery receipts. File reads have their own resource guards.
  bot_deliver_files: delivery,
  bot_return_files: delivery,
  // The authorized library owns its reads, independent of the conversation workspace.
  bot_project_knowledge: result,
  bot_browser: { coordination: false, resource: "browser" },
  bot_request_browser_help: { coordination: true, resource: "browser" }
} satisfies Record<string, Policy>

export function botToolPolicy(name: string): Policy | undefined {
  return Object.hasOwn(policies, name) ? policies[name as keyof typeof policies] : undefined
}

export function isBotCoordinationTool(name: string): boolean {
  return botToolPolicy(name)?.coordination === true
}

const registered = new WeakMap<object, string>()

/** Mark only the host's assembled tools, before adding plugin and runtime tools. */
export function registerBotTools<T extends readonly { name?: string }[]>(tools: T): T {
  for (const tool of tools) {
    if (tool.name && botToolPolicy(tool.name)) registered.set(tool, tool.name)
  }
  return tools
}

export function isRegisteredBotTool(tool: unknown, name: string): boolean {
  return !!tool && typeof tool === "object" && registered.get(tool) === name
}

// null = normal resource gating. An empty sequence means no local ordering is needed.
export function botToolSequence(
  tool: unknown, name: string | undefined, args: unknown,
  hostEnabled: boolean, browserEnabled: boolean
): string | null {
  if (!name || !isRegisteredBotTool(tool, name)) return null
  const spec = botToolPolicy(name)!
  const input = args && typeof args === "object" && !Array.isArray(args) ? args as Args : {}
  if (spec.resource === "host" && hostEnabled) return spec.sequence?.(input) ?? ""
  if (spec.resource === "workspace" && hostEnabled) return spec.sequence?.(input) ?? null
  if (spec.resource === "browser") {
    if (name === "bot_request_browser_help") return hostEnabled || browserEnabled ? "" : null
    if (hostEnabled && input.action === "request_help") return ""
    if (browserEnabled && typeof input.action === "string" && browserActions.has(input.action)) return ""
  }
  return null
}
