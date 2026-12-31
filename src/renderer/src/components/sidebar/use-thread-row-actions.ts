import { useCallback, useRef, useState } from "react"
import { toast } from "sonner"
import type { Thread } from "@/types"
import type { SidebarGuard } from "../../../../shared/chat-sidebar"
import { useAppStore } from "@/lib/store"
import { cleanupDeletedThreadIfResident, deleteThreadGroupSequentially, type ThreadDeletionState } from "@/lib/thread-group-deletion"

type ThreadTarget = Thread & { guard?: SidebarGuard }

/** Shared sidebar operations; requirement mode only supplies its association lifecycle. */
export function useThreadRowActions({ threads, threadStateSummaries, cleanupThread, markRead, deleteTarget }: {
  threads: readonly Thread[]
  threadStateSummaries: Record<string, ThreadDeletionState | undefined>
  cleanupThread: (threadId: string) => void
  markRead: (threadId: string) => void
  deleteTarget?: (target: ThreadTarget) => Promise<void>
}) {
  const deleteThread = useAppStore(state => state.deleteThread)
  const updateThread = useAppStore(state => state.updateThread)
  const forkThread = useAppStore(state => state.forkThread)
  const editingGuard = useRef<SidebarGuard | undefined>(undefined)
  const [editingThreadId, setEditingThreadId] = useState<string | null>(null)
  const [editingTitle, setEditingTitle] = useState("")
  const [threadToDelete, setThreadToDelete] = useState<ThreadTarget | null>(null)
  const [exportingThreadId, setExportingThreadId] = useState<string | null>(null)
  const [forkingThreadId, setForkingThreadId] = useState<string | null>(null)
  const [forkDialogThread, setForkDialogThread] = useState<ThreadTarget | null>(null)
  const exportingThreadIdRef = useRef<string | null>(null)
  const forkingThreadIdRef = useRef<string | null>(null)
  const threadStateSummariesRef = useRef(threadStateSummaries)
  threadStateSummariesRef.current = threadStateSummaries

  const deletingRef = useRef(false)
  const [confirmingDelete, setConfirmingDelete] = useState(false)

  const startEditing = (threadId: string, currentTitle: string): void => {
    setEditingThreadId(threadId)
    setEditingTitle(currentTitle || "")
  }

  const saveTitle = async (): Promise<void> => {
    if (editingThreadId && editingTitle.trim() &&
        editingTitle.trim() !== (threads.find(thread => thread.thread_id === editingThreadId)?.title || "")) {
      try {
        await updateThread(editingThreadId, { title: editingTitle.trim() }, editingGuard.current)
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "重命名失败")
      }
    }
    setEditingThreadId(null)
    setEditingTitle("")
  }

  const cancelEditing = (): void => {
    setEditingThreadId(null)
    setEditingTitle("")
  }

  const confirmDeleteThread = useCallback(async () => {
    if (!threadToDelete || deletingRef.current) return
    deletingRef.current = true
    setConfirmingDelete(true)
    try {
      const result = await deleteThreadGroupSequentially([threadToDelete.thread_id], {
        deleteThread: id => deleteTarget ? deleteTarget(threadToDelete) : deleteThread(id, { sidebarGuard: threadToDelete.guard }),
        cleanupThread: (threadId) =>
          cleanupDeletedThreadIfResident(threadId, threadStateSummariesRef.current, cleanupThread),
        markRead
      })
      if (result.remainingIds.length > 0) throw result.error ?? new Error("删除会话失败")
      setThreadToDelete(null)
    } catch (error) {
      console.error("[ThreadSidebar] Failed to delete thread:", error)
      toast.error(
        error instanceof Error
          ? error.message.replace(/^Error invoking remote method '[^']+': Error:\s*/u, "")
          : "删除会话失败"
      )
    } finally {
      deletingRef.current = false
      setConfirmingDelete(false)
    }
  }, [cleanupThread, deleteThread, deleteTarget, markRead, threadToDelete])

  const handleExportThread = useCallback(async (thread: Thread, guard?: SidebarGuard): Promise<void> => {
    if (exportingThreadIdRef.current) return
    exportingThreadIdRef.current = thread.thread_id
    setExportingThreadId(thread.thread_id)
    try {
      const result = await window.api.threads.exportSession(thread.thread_id, guard)
      if (result.canceled) return
      if (result.success) {
        toast.success("会话已导出")
        return
      }
      toast.error(result.error || "导出会话失败")
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "导出会话失败")
    } finally {
      if (exportingThreadIdRef.current === thread.thread_id) {
        exportingThreadIdRef.current = null
        setExportingThreadId(null)
      }
    }
  }, [])

  const handleForkThread = useCallback(
    async (thread: Thread, guard?: SidebarGuard): Promise<void> => {
      if (forkingThreadIdRef.current) return
      forkingThreadIdRef.current = thread.thread_id
      setForkingThreadId(thread.thread_id)
      try {
        const forked = await forkThread({ sourceThreadId: thread.thread_id, sidebarGuard: guard })
        markRead(forked.thread_id)
        toast.success("已从当前 checkpoint 创建新会话")
      } catch (error) {
        toast.error(error instanceof Error ? error.message : "Fork 会话失败")
      } finally {
        if (forkingThreadIdRef.current === thread.thread_id) {
          forkingThreadIdRef.current = null
          setForkingThreadId(null)
        }
      }
    },
    [forkThread, markRead]
  )

  const openForkCheckpointDialog = useCallback((thread: Thread, guard?: SidebarGuard): void => {
    setForkDialogThread({ ...thread, guard })
  }, [])

  const handleForkCheckpointBusyChange = useCallback((threadId: string | null): void => {
    forkingThreadIdRef.current = threadId
    setForkingThreadId(threadId)
  }, [])

  return { editingGuard, editingThreadId, setEditingThreadId, editingTitle, setEditingTitle, startEditing, saveTitle, cancelEditing,
    threadToDelete, setThreadToDelete, confirmDeleteThread, confirmingDelete, exportingThreadId, handleExportThread,
    forkingThreadId, handleForkThread, forkDialogThread, setForkDialogThread, openForkCheckpointDialog, handleForkCheckpointBusyChange }
}
