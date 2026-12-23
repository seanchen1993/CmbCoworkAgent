import { useEffect, useState } from "react"
import type { BotClient, BotDefinition } from "../../../../shared/bots/contracts"
import {
  usesBotMainThread,
  type BotGroupContextSelection
} from "../../../../shared/bots/im-channel"

export type GroupStartDraft = {
  start: "blank" | "import" | "current"
  includeHistory: boolean
  includeWorkspaceFiles: boolean
  /** Undefined uses the recent private runs. An explicit empty list means no tasks. */
  workIds?: string[]
}

export function groupStartDraft(selection?: BotGroupContextSelection): GroupStartDraft {
  if (!selection) return { start: "blank", includeHistory: true, includeWorkspaceFiles: true }
  const includeHistory = selection.mode === "copy_private_history"
  const workIds = "workIds" in selection ? selection.workIds : []
  const includeWorkspaceFiles =
    "includeWorkspaceFiles" in selection && !!selection.includeWorkspaceFiles
  return {
    start:
      selection.mode === "connect_current"
        ? "current"
        : includeHistory || selection.mode === "copy_tasks" || includeWorkspaceFiles
          ? "import"
          : "blank",
    includeHistory,
    workIds,
    includeWorkspaceFiles
  }
}

const importListFormat = new Intl.ListFormat("zh-CN")

/** Both binding an existing group and creating one must freeze the exact displayed selection. */
export function useGroupStartSelection({
  bot,
  works,
  groupStart,
  createKey,
  enabled = true,
  reconnecting = false,
  retrying = false,
  retrySelection
}: {
  bot: BotDefinition
  works: BotClient["works"]
  groupStart: GroupStartDraft
  createKey: string
  enabled?: boolean
  reconnecting?: boolean
  retrying?: boolean
  retrySelection?: BotGroupContextSelection
}) {
  const [recentWorks, setRecentWorks] = useState<{ key: string; ids: string[] | null }>()
  const importing = enabled && groupStart.start === "import"
  const shared = usesBotMainThread(bot.threadContext?.mode)
  const privateHistoryAfter = bot.threadContext?.privateHistoryAfter
  const includeHistory = importing && groupStart.includeHistory && !shared
  const includeWorkspaceFiles =
    importing && groupStart.includeWorkspaceFiles && !shared && privateHistoryAfter === undefined
  const recentKey = JSON.stringify([createKey, bot.threadId, privateHistoryAfter])
  const useRecent =
    importing &&
    groupStart.workIds === undefined &&
    !!works?.recentForGroupImport &&
    !shared &&
    !retrying &&
    !reconnecting
  const recent = useRecent && recentWorks?.key === recentKey ? recentWorks : undefined
  const awaitingRecent = useRecent && !recent?.ids
  const workIds = importing ? (groupStart.workIds ?? recent?.ids ?? []) : []
  const needsImport =
    importing &&
    !awaitingRecent &&
    !includeHistory &&
    !includeWorkspaceFiles &&
    !workIds.length &&
    !retrying
  const importItems = [
    includeHistory && (privateHistoryAfter === undefined ? "私聊记录" : "恢复私聊后的聊天记录"),
    includeWorkspaceFiles && "工作区文件",
    workIds.length > 0 && `${useRecent ? "最近运行的 " : ""}${workIds.length} 项任务`
  ].filter((item): item is string => typeof item === "string")
  const recentFailed = recent?.ids === null
  const legacyTaskRetry = !!(
    retrySelection &&
    "workIds" in retrySelection &&
    retrySelection.workIds.length &&
    !retrySelection.useOriginalTaskWorkspaces
  )
  const summary = awaitingRecent
    ? recentFailed
      ? ""
      : "正在读取最近运行的任务…"
    : importItems.length
      ? `${importListFormat.format(importItems)}会带入群聊。${workIds.length && !legacyTaskRetry ? "有专用目录的任务沿用原目录，修改会影响原文件。" : "之后两边各自聊天。"}`
      : ""
  useEffect(() => {
    if (!useRecent || recent || !works?.recentForGroupImport) return
    let active = true
    works.recentForGroupImport(bot.id).then(
      (ids) => {
        if (active) setRecentWorks({ key: recentKey, ids })
      },
      () => {
        if (active) setRecentWorks({ key: recentKey, ids: null })
      }
    )
    return () => {
      active = false
    }
  }, [useRecent, recent, recentKey, works, bot.id])
  const workspace = includeWorkspaceFiles ? { includeWorkspaceFiles: true as const } : {}
  const selection: BotGroupContextSelection =
    groupStart.start === "current"
      ? { mode: "connect_current" }
      : includeHistory || workIds.length
        ? {
            mode: includeHistory ? "copy_private_history" : "copy_tasks",
            workIds,
            ...(workIds.length ? { useOriginalTaskWorkspaces: true as const } : {}),
            ...workspace
          }
        : { mode: "independent", ...workspace }
  return {
    selection,
    shared,
    needsImport,
    awaitingRecent,
    includeWorkspaceFiles,
    legacyTaskRetry,
    setRecentWorks,
    picker: {
      bot,
      works,
      draft: groupStart,
      workIds,
      summary,
      noRecentRuns: recent?.ids?.length === 0,
      recentFailed,
      onRetry: () => setRecentWorks(undefined),
      legacyTaskRetry
    }
  }
}
