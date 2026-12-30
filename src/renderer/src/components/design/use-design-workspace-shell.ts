import { useCallback, useEffect, useRef, useState } from "react"
import { useRequirementProductStore } from "@/lib/requirement-product-store"
import { compareDesignSessionPosition } from "../../../../shared/design-session-order"
import type { DesignAction, DesignDirectory } from "./DesignSidebarItem"
import { getDesignSessionClient } from "./session-client"
import { initializeDesignSessions } from "./design-session-bootstrap"
import {
  reconcileDesignTarget,
  reportDesignError,
  useDesignWorkspaceController,
  type DesignTarget
} from "./use-design-workspace-controller"

export interface DesignWorkspaceShellState {
  target: DesignTarget
  error: string
  conversationOpen: boolean
  onConversationOpenChange: (open: boolean) => void
  confirmImportCancellation: ((leave: boolean) => void) | null
  ready: boolean
  loadFailed: boolean
  retry: () => void
  action: DesignAction | null
  act: (action: DesignAction | null) => void
  directory: DesignDirectory
  showToast: (message: string) => void
  toast: { message: string } | null
  isVectorCanvas: boolean
}

export function useDesignWorkspaceShell(): DesignWorkspaceShellState {
  const client = getDesignSessionClient()
  const {
    target,
    error,
    conversationOpen,
    onConversationOpenChange,
    searchQuery: query,
    confirmImportCancellation
  } = useDesignWorkspaceController()
  const [ready, setReady] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [, refresh] = useState(0)
  const [action, act] = useState<DesignAction | null>(null)
  const [selection, select] = useState<Set<string> | null>(null)
  const [toast, setToast] = useState<{ message: string } | null>(null)
  const [exportingSessionId, setExportingSessionId] = useState<string | null>(null)
  const exportingSessionIdRef = useRef<string | null>(null)
  const showToast = useCallback((message: string) => setToast({ message }), [])

  const exportSession = useCallback(
    async (id: string): Promise<void> => {
      if (exportingSessionIdRef.current) return
      exportingSessionIdRef.current = id
      setExportingSessionId(id)
      try {
        const result = await client.exportSession(id)
        if (result.canceled) return
        if (result.success) {
          showToast("会话已导出")
          return
        }
        showToast(result.error || "导出会话失败")
      } catch (error) {
        showToast(error instanceof Error ? error.message : "导出会话失败")
      } finally {
        if (exportingSessionIdRef.current === id) {
          exportingSessionIdRef.current = null
          setExportingSessionId(null)
        }
      }
    },
    [client, showToast]
  )

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(
      () => setToast((current) => (current === toast ? null : current)),
      3000
    )
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    let mounted = true
    let initialized = false
    const update = () => {
      if (initialized) {
        reconcileDesignTarget(
          client.list(),
          useRequirementProductStore.getState().navigation?.target === "design"
        )
      }
      refresh((value) => value + 1)
    }
    const off = client.subscribe(update)
    void initializeDesignSessions()
      .then(() => {
        if (!mounted) return
        initialized = true
        update()
        setReady(true)
      })
      .catch((cause) => {
        if (!mounted) return
        setLoadFailed(true)
        reportDesignError(cause)
      })
    return () => {
      mounted = false
      off()
      useDesignWorkspaceController.getState().confirmImportCancellation?.(false)
    }
  }, [client, loadAttempt])

  const directory: DesignDirectory = {
    sessions: client.list().sort(compareDesignSessionPosition),
    groups: client.listGroups(),
    selection,
    select,
    act,
    searching: !!query.trim(),
    exportSession,
    exportingSessionId
  }
  const isVectorCanvas =
    target.kind === "session" &&
    directory.sessions.some((item) => item.id === target.id && item.canvas)

  return {
    target,
    error,
    conversationOpen,
    onConversationOpenChange,
    confirmImportCancellation,
    ready,
    loadFailed,
    retry: () => {
      useDesignWorkspaceController.setState({ error: "" })
      setLoadFailed(false)
      setLoadAttempt((value) => value + 1)
    },
    action,
    act,
    directory,
    showToast,
    toast,
    isVectorCanvas
  }
}

export function getDesignWorkspaceContentKey(state: DesignWorkspaceShellState): string {
  const target = state.target
  if (target.kind === "draft") return `draft:${target.draft.draftId}`
  return `${target.kind}:${target.id}`
}

