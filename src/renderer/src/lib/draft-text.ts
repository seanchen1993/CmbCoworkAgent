import { useEffect, useMemo, useState } from "react"
import { MAX_ATTACHMENT_PICKER_FILES, type FileAttachment } from "../../../shared/file-attachment"
import type { FileJobScope } from "../../../shared/file-jobs"
import { ordinarySubmissionFile } from "./attachment-preflight"

export function releaseDraftText(files: readonly FileAttachment[], retained: readonly FileAttachment[] = []) {
  const keep = new Set(retained.map(file => file.draftTextToken))
  const tokens = [...new Set(files.flatMap(file => file.draftTextToken && !keep.has(file.draftTextToken)
    ? [file.draftTextToken] : []))]
  for (let i = 0; i < tokens.length; i += MAX_ATTACHMENT_PICKER_FILES) {
    const batch = tokens.slice(i, i + MAX_ATTACHMENT_PICKER_FILES)
    void window.api.file.releaseDraftText(batch).catch(() => undefined)
  }
}

/** Never write a model-sized preview over a signed draft. The full candidate may
 * still be needed after switching back to a larger model or removing a file. */
export function useDraftTextPreview(enabled: boolean, files: FileAttachment[], threadId: string,
  workspacePath: string | null, modelId: string | undefined, usedInputTokens: number | undefined,
  userTextChars: number, endpointPolicy: string, entry?: FileJobScope["entry"]) {
  const scope = useMemo<FileJobScope>(() => ({
    kind: "thread", threadId, workspacePath, modelId, usedInputTokens, userTextChars,
    previewOnly: true, ...(entry ? { entry } : {})
  }), [threadId, workspacePath, modelId, usedInputTokens, userTextChars, entry])
  const [preview, setPreview] = useState<{
    scope: FileJobScope
    endpointPolicy: string
    files: FileAttachment[]
    result?: FileAttachment[]
    error?: string
  }>()
  const active = enabled && files.some(file => file.draftTextToken)
  useEffect(() => {
    let current = true
    const timer = setTimeout(async () => {
      if (!active) {
        setPreview(undefined)
        return
      }
      try {
        const result = await window.api.file.allocateDraft(scope, files.map(ordinarySubmissionFile))
        if (current) setPreview({ scope, endpointPolicy, files, result })
      } catch (cause) {
        if (current) setPreview({ scope, endpointPolicy, files,
          error: cause instanceof Error ? cause.message : "暂时无法核对附件正文" })
      }
    }, active ? 120 : 0)
    return () => { current = false; clearTimeout(timer) }
  }, [active, files, scope, endpointPolicy])
  return active && preview?.scope === scope && preview.endpointPolicy === endpointPolicy &&
    preview.files === files ? preview : undefined
}
