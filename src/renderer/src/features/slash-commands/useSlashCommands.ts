import { useCallback, useMemo, useState } from "react"
import type { SkillMetadata } from "@/types"
import { isGoalClearAlias, splitGoalTransportPayload } from "../../../../shared/goal-slash"
import { BUILTIN_BROWSER_COMMAND } from "../builtin-browser/builtin-browser"
import { COMPACT_COMMAND_PREFIX } from "../../../../shared/context-compaction-events"

export type SlashCommandItem = {
  id: string
  title: string
  command: string
  usage?: string
  description: string
  insertText: string
  keywords: string[]
}

export type PopoverMode =
  | { kind: "closed" }
  | {
      kind: "slash"
      filter: string
      commands: SlashCommandItem[]
      skills: SkillMetadata[]
    }

const COMPACT_COMMAND: SlashCommandItem = {
  id: "compact",
  title: "压缩上下文",
  command: "/compact",
  usage: "/compact [压缩要求]",
  description: "整理当前对话，可指定要保留的内容",
  insertText: COMPACT_COMMAND_PREFIX,
  keywords: ["compact", "压缩", "上下文", "摘要", "总结"]
}

// Bot-managed threads use bot_browser. The workbench browser shortcut is desktop-only.
export const BOT_WORK_SLASH_COMMANDS = [COMPACT_COMMAND]

const GENERAL_SLASH_COMMANDS: SlashCommandItem[] = [
  {
    id: "goal",
    title: "目标",
    command: "/goal",
    usage: "/goal <目标/完成标准>",
    description: "设置可验收的长期任务；完成前会自动继续，/goal 查看状态",
    insertText: "/goal ",
    keywords: ["goal", "目标", "长期任务", "自动续跑", "完成条件"]
  },
  BUILTIN_BROWSER_COMMAND,
  COMPACT_COMMAND
]

export const BTW_SLASH_COMMANDS: SlashCommandItem[] = [
  ...GENERAL_SLASH_COMMANDS,
  {
    id: "btw",
    title: "辅助对话",
    command: "/btw",
    usage: "/btw <问题>",
    description: "在右侧参考当前对话提问",
    insertText: "/btw ",
    keywords: ["side", "辅助对话", "侧边", "追问"]
  }
]

export function isGoalSlashCommandInput(input: string): boolean {
  const trimmed = input.trim()
  return /^\/goal(?:$|\s+)/i.test(trimmed)
}

export function isBareGoalSlashCommandInput(input: string): boolean {
  return input.trim().toLowerCase() === "/goal"
}

export function isGoalSlashControlCommandInput(input: string): boolean {
  const { commandText, payload } = splitGoalTransportPayload(input)
  const trimmed = commandText.trim()
  if (!/^\/goal(?:$|\s+)/i.test(trimmed)) return false
  if (payload) return false

  const arg = trimmed.slice("/goal".length).trim().toLowerCase()
  return arg === "" || arg === "status" || arg === "pause" || isGoalClearAlias(arg)
}

export function isGoalSlashResumeCommandInput(input: string): boolean {
  const { commandText, payload } = splitGoalTransportPayload(input)
  const trimmed = commandText.trim()
  if (!/^\/goal(?:$|\s+)/i.test(trimmed)) return false
  if (payload) return false

  const arg = trimmed.slice("/goal".length).trim().toLowerCase()
  return arg === "resume"
}

export function isGoalSlashTransportSensitiveControlCommandInput(input: string): boolean {
  const { commandText } = splitGoalTransportPayload(input)
  const trimmed = commandText.trim()
  if (!/^\/goal(?:$|\s+)/i.test(trimmed)) return false

  const arg = trimmed.slice("/goal".length).trim().toLowerCase()
  return (
    arg === "" || arg === "status" || arg === "pause" || arg === "resume" || isGoalClearAlias(arg)
  )
}

export function isGoalTerminatingControlCommandInput(input: string): boolean {
  const { commandText, payload } = splitGoalTransportPayload(input)
  const trimmed = commandText.trim()
  if (!/^\/goal(?:$|\s+)/i.test(trimmed)) return false
  if (payload) return false

  const arg = trimmed.slice("/goal".length).trim().toLowerCase()
  return arg === "pause" || isGoalClearAlias(arg)
}

export function resolveGoalRuntimeComposerState(params: {
  input: string
  isLoading: boolean
  historyLoading: boolean
  slashModeKind: PopoverMode["kind"]
  hasActiveGoal?: boolean
  hasPendingTransportPayload?: boolean
  goalControlAllowedWhileLoading?: boolean
}) {
  const {
    input,
    isLoading,
    historyLoading,
    slashModeKind,
    hasActiveGoal = false,
    hasPendingTransportPayload = false,
    goalControlAllowedWhileLoading = true
  } = params
  const bareGoalWithPendingTransport =
    hasPendingTransportPayload && isBareGoalSlashCommandInput(input)
  const goalControlWithPendingTransport =
    hasPendingTransportPayload && isGoalSlashTransportSensitiveControlCommandInput(input)
  const canSubmitGoalCommandWhileLoading =
    isLoading &&
    hasActiveGoal &&
    goalControlAllowedWhileLoading &&
    isGoalSlashControlCommandInput(input) &&
    !bareGoalWithPendingTransport &&
    !goalControlWithPendingTransport

  return {
    inputDisabled: historyLoading,
    composerControlsDisabled: isLoading || historyLoading,
    canSubmitGoalCommandWhileLoading,
    allowSubmitWhileLoading: canSubmitGoalCommandWhileLoading,
    showGoalSendButtonWhileLoading: canSubmitGoalCommandWhileLoading,
    goalSendButtonDisabledWhileLoading:
      slashModeKind === "slash" && !isBareGoalSlashCommandInput(input)
  }
}

function commandMatchesFilter(command: SlashCommandItem, filter: string): boolean {
  if (!filter) return true
  return [command.command, command.title, command.description, ...command.keywords].some((value) =>
    value.toLowerCase().includes(filter)
  )
}

export function findInlineSlashQuery(input: string, caret: number) {
  if (!input.includes("/") || /\S/u.test(input.charAt(caret))) return null
  const match = input.slice(0, caret).match(/(?:^|\s)(\/[^\s/]*)$/u)
  if (!match) return null
  return { query: match[1], start: caret - match[1].length, end: caret }
}

export function buildSlashPopoverMode(params: {
  input: string
  skills: SkillMetadata[]
  skillSelected: boolean
  browserSelected?: boolean
  generalCommands?: SlashCommandItem[]
  showEmptyResults?: boolean
}): PopoverMode {
  const { input, skills, skillSelected, browserSelected = false, showEmptyResults = true } = params

  if (skillSelected || browserSelected) return { kind: "closed" }
  if (!input.startsWith("/")) return { kind: "closed" }

  const filter = input.slice(1).toLowerCase()
  if (/\s/.test(filter)) return { kind: "closed" }

  const commands = (params.generalCommands ?? GENERAL_SLASH_COMMANDS).filter((command) => commandMatchesFilter(command, filter))
  const filteredSkills = filter
    ? skills.filter(
        (s) =>
          s.name.toLowerCase().includes(filter) ||
          (s.description ?? "").toLowerCase().includes(filter)
      )
    : skills

  if (!showEmptyResults && filter && !commands.length && !filteredSkills.length) return { kind: "closed" }
  return { kind: "slash", filter, commands, skills: filteredSkills }
}

/**
 * Popover state machine for `/<filter>` command and skill selection.
 *
 * Open when: input starts with `/` AND no skill is already picked AND the filter
 * has no whitespace (anything with a space is plain text, not a command).
 *
 * `skillSelected = true` keeps the popover closed so typing `/` again after
 * selection doesn't reopen it — the user has to remove the chip first.
 */
export function useSlashCommands(params: {
  input: string
  skills: SkillMetadata[]
  skillSelected: boolean
  browserSelected?: boolean
  generalCommands?: SlashCommandItem[]
  showEmptyResults?: boolean
}) {
  const { input, skills, skillSelected, browserSelected = false, generalCommands, showEmptyResults } = params
  const [selectedIdx, setSelectedIdx] = useState(0)

  const mode = useMemo<PopoverMode>(() => {
    return buildSlashPopoverMode({
      input,
      skills,
      skillSelected,
      browserSelected,
      generalCommands,
      showEmptyResults
    })
  }, [input, skills, skillSelected, browserSelected, generalCommands, showEmptyResults])

  // Reset highlight to top whenever the popover (re-)opens or the filter changes,
  // so pressing Enter right after typing never selects a stale carry-over item.
  // useState rather than a ref to play nicely with StrictMode's double-invoke.
  const currentKey = mode.kind === "slash" ? `slash:${mode.filter}` : "closed"
  const [prevKey, setPrevKey] = useState(currentKey)
  if (currentKey !== prevKey) {
    setPrevKey(currentKey)
    if (selectedIdx !== 0) setSelectedIdx(0)
  }

  const totalItems = mode.kind === "slash" ? mode.commands.length + mode.skills.length : 0
  const clampedIdx = totalItems === 0 ? 0 : Math.min(selectedIdx, totalItems - 1)

  const moveSelection = useCallback(
    (delta: number) => {
      if (totalItems === 0) return
      setSelectedIdx((prev) => (prev + delta + totalItems) % totalItems)
    },
    [totalItems]
  )

  const resetSelection = useCallback(() => setSelectedIdx(0), [])

  return {
    mode,
    selectedIdx: clampedIdx,
    moveSelection,
    resetSelection,
    setSelectedIdx
  }
}
