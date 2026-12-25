import { retainDocumentForUndo } from "./draft-document-tickets"
import { holdSubmittingImports } from "./attachment-qa"
import type { ThreadActions, ThreadState } from "./thread-context"

type FileDraft = Pick<ThreadState, "draftInput" | "draftInline" | "draftAttachments" |
  "draftMentionedWorkspaceFiles" | "draftPromptHistoryCursor" | "draftSkill" | "draftBuiltinBrowser" | "workspacePath">

/** Move an ordinary file draft out of the editor while the main process checks it.
 * Keep its original documents alive until admission, including across tab changes. */
export function detachFileDraft(
  read: () => FileDraft,
  actions: Pick<ThreadActions, "setDraftInput" | "setDraftMentionedWorkspaceFiles" | "setDraftSkill" | "setDraftBuiltinBrowser">,
  release: (files: FileDraft["draftAttachments"]) => void
) {
  const { draftAttachments, draftMentionedWorkspaceFiles, draftInput, draftInline,
    draftPromptHistoryCursor, draftSkill, draftBuiltinBrowser, workspacePath } = read()
  const holds = draftAttachments.map(retainDocumentForUndo)
  const finishImports = holdSubmittingImports(draftAttachments)
  const empty: FileDraft["draftAttachments"] = []
  const noMentions: FileDraft["draftMentionedWorkspaceFiles"] = []
  actions.setDraftInput("", undefined, empty)
  actions.setDraftMentionedWorkspaceFiles(noMentions)
  if (draftSkill) actions.setDraftSkill(null)
  if (draftBuiltinBrowser) actions.setDraftBuiltinBrowser(false)
  let settled = false
  return (accepted: boolean) => {
    if (settled) return
    settled = true
    const next = read()
    // Identity guards also exclude a closed/recreated thread with the same ID.
    const restore = !accepted && next.workspacePath === workspacePath &&
      next.draftAttachments === empty && next.draftMentionedWorkspaceFiles === noMentions &&
      !next.draftInput && !next.draftInline && !next.draftSkill && !next.draftBuiltinBrowser
    if (restore) {
      actions.setDraftInput(draftInput, draftPromptHistoryCursor, draftAttachments, draftInline)
      actions.setDraftMentionedWorkspaceFiles(draftMentionedWorkspaceFiles)
      if (draftSkill) actions.setDraftSkill(draftSkill)
      if (draftBuiltinBrowser) actions.setDraftBuiltinBrowser(true)
    }
    finishImports(restore ? draftAttachments : next.draftAttachments)
    for (const hold of holds) hold?.(restore)
    if (!restore) release(draftAttachments)
  }
}
