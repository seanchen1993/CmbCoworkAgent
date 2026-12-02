import { relative } from "node:path"
import type { ChatProject } from "../../shared/chat-project"
import type { BotSchedule } from "../../shared/bots/contracts"
import type { BotSkillSelection } from "../../shared/bots/skill-selection"
import type { BotWorkScheduleMonitor } from "../../shared/bots/schedule-observation"
import type {
  HarnessAdapterSnapshot,
  HarnessFeatureSessionSnapshot,
  HarnessProjectCreatorMetadata,
  HarnessProjectMetadata,
  HarnessRequestUserInputConfig
} from "../../shared/harness-board-types"
import { isManagedWorkspace } from "../storage-management/managed-workspace"
import { isWithin } from "./filesystem"

type RootCheck = (text: string) => boolean
type PathField = "workspacePath" | "sessionWorkspacePath" | "skillPath"
type Rule = "text" | "guard" | PathField | { readonly [field: string]: Rule }
type Fields<T> = Record<keyof T, Rule>

// "guard" also applies to undeclared fields. IDs, executable inputs, and unknown
// substructures carrying a managed path must not silently become historical prose.
const chatProject = {
  code: "guard",
  name: "text",
  fromLean: "guard"
} satisfies Fields<ChatProject>

const harnessFeature = {
  launchStageName: "text",
  requestUserInputConfig: {
    allowAutoResolution: "guard",
    defaultTimeoutMs: "guard",
    autoResolutionType: "guard",
    userMessage: "text"
  } satisfies Fields<HarnessRequestUserInputConfig>
} satisfies Fields<HarnessFeatureSessionSnapshot>

const project = {
  projectId: "guard",
  name: "text",
  description: "text",
  projectCode: "guard",
  projectFromLean: "guard",
  isTestProject: "guard",
  projectDir: "guard",
  systemId: "guard",
  systemName: "text",
  workspacePath: "workspacePath",
  knowledgeBaseIds: "guard",
  systemConstraintFirstLoadedAt: "guard",
  managedRunFirstStartedAt: "guard",
  "harness-adapter": {
    id: "guard",
    name: "text",
    version: "guard",
    type: "guard"
  } satisfies Fields<HarnessAdapterSnapshot>,
  creator: {
    sapId: "guard",
    ystId: "guard",
    userName: "text",
    orgName: "text",
    pathName: "text",
    upperOrgLv0: "text",
    upperOrgLv1: "text"
  } satisfies Fields<HarnessProjectCreatorMetadata>,
  lifecycle: {
    status: "guard",
    createAt: "guard",
    updateAt: "guard"
  } satisfies Fields<HarnessProjectMetadata["lifecycle"]>,
  workspace: { path: "workspacePath" },
  sessionWorkspacePath: "sessionWorkspacePath"
} satisfies Fields<
  HarnessProjectMetadata & { workspace?: { path: string }; sessionWorkspacePath?: string }
>

const schedule = {
  name: "text",
  message: "text",
  frequency: "guard",
  runAt: "guard",
  runAtTime: "guard",
  weekday: "guard",
  intervalMinutes: "guard",
  enabled: "guard",
  sourceTaskId: "guard",
  audienceKey: "guard",
  workId: "guard",
  dedicatedWork: "guard",
  groupWorkSchedule: "guard",
  explicitSkill: { name: "text", path: "skillPath" } satisfies Fields<BotSkillSelection>,
  delivery: "guard",
  desktopWork: "guard",
  workUnavailable: "guard",
  workMonitor: {
    workId: "guard",
    mode: "guard",
    expiresAt: "guard",
    generation: "guard",
    ended: "guard",
    lastSuccessful: {
      workId: "guard",
      title: "text",
      workState: "guard",
      executionState: "guard",
      dispatchStopped: "guard",
      backgroundBusy: "guard",
      pendingPeers: "guard",
      resultDependencyUnavailable: "guard",
      result: "guard"
    } satisfies Fields<NonNullable<BotWorkScheduleMonitor["lastSuccessful"]>>
  } satisfies Fields<BotWorkScheduleMonitor>,
  fixedReminder: "guard",
  id: "guard",
  botId: "guard",
  version: "guard",
  nextRunAt: "guard",
  timezone: "guard",
  lastTriggeredAt: "guard",
  pendingOccurrenceId: "guard"
} satisfies Fields<BotSchedule>

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/** Inspect only the object being parsed. Unknown field names can themselves contain paths. */
function visit(
  value: unknown,
  rules: Readonly<Record<string, Rule>>,
  hasOldRoot: RootCheck,
  visitPath?: (owner: Record<string, unknown>, key: string, value: string, field: PathField) => void
): boolean {
  if (!record(value)) return !hasOldRoot(JSON.stringify(value))
  for (const [key, item] of Object.entries(value)) {
    const rule = Object.prototype.hasOwnProperty.call(rules, key) ? rules[key] : "guard"
    if (rule === "guard") {
      if (hasOldRoot(JSON.stringify([key, item]))) return false
    } else if (typeof rule === "object") {
      if (!visit(item, rule, hasOldRoot, visitPath)) return false
    } else if (typeof item !== "string") {
      if (hasOldRoot(JSON.stringify(item))) return false
    } else if (rule !== "text") {
      visitPath?.(value, key, item, rule)
    }
  }
  return true
}

export function threadTextReferencesKnown(field: string, value: unknown, hasOldRoot: RootCheck) {
  if (field === "chatProject") return visit(value, chatProject, hasOldRoot)
  if (field === "harnessFeature") return visit(value, harnessFeature, hasOldRoot)
  return undefined
}

export function convertHarnessProjects(
  raw: string,
  source: string,
  refs: { hasOldRoot: RootCheck; path?(value: string, field: string): string }
): string {
  if (!refs.hasOldRoot(raw)) return raw
  const board = JSON.parse(raw)
  if (board?.version !== 1 || !Array.isArray(board.projects))
    throw new Error("不支持此版本的项目工作区登记")
  for (const [key, value] of Object.entries(board)) {
    if (key !== "projects" && refs.hasOldRoot(JSON.stringify([key, value])))
      throw new Error("项目登记仍包含未识别的旧工作区引用")
  }
  let changed = false
  for (const entry of board.projects) {
    if (
      !record(entry) ||
      (typeof entry.workspacePath !== "string" &&
        !(record(entry.workspace) && typeof entry.workspace.path === "string"))
    )
      throw new Error("项目工作区记录不完整")
    const ok = visit(entry, project, refs.hasOldRoot, (owner, key, path, field) => {
      if (
        field === "workspacePath" &&
        isWithin(source, path) &&
        !isManagedWorkspace(relative(source, path))
      )
        throw new Error("项目引用的源目录不是应用托管的项目工作区")
      if (!refs.path) return
      const next = refs.path(path, field)
      if (refs.hasOldRoot(JSON.stringify(next)))
        throw new Error("项目登记仍包含未识别的旧工作区引用")
      owner[key] = next
      changed ||= path !== next
    })
    if (!ok) throw new Error("项目登记仍包含未识别的旧工作区引用")
  }
  return changed ? JSON.stringify(board) : raw
}

export function convertBotSchedule(
  raw: string,
  refs: { hasOldRoot: RootCheck; botSkillPath?(value: string): string }
): string {
  if (!refs.hasOldRoot(raw)) return raw
  const row = JSON.parse(raw)
  if (
    row?.explicitSkill &&
    (!record(row.explicitSkill) ||
      typeof row.explicitSkill.name !== "string" ||
      typeof row.explicitSkill.path !== "string")
  )
    throw new Error("Bot 技能选择格式异常")
  let changed = false
  const ok = visit(row, schedule, refs.hasOldRoot, (owner, key, path) => {
    if (!refs.botSkillPath) return
    // The runtime matches the exact installation in the host's skill registry. Keep
    // external installations at their original path, including user-owned checkouts.
    const next = refs.botSkillPath(path)
    owner[key] = next
    changed ||= path !== next
  })
  if (!ok) throw new Error("Bot 历史引用需要专用转换：bot_schedules.payload")
  return changed ? JSON.stringify(row) : raw
}
