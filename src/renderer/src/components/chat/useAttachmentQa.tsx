import { useLayoutEffect, useRef, useState } from "react"
import { FileQuestion, History } from "lucide-react"
import { releaseQaImports } from "@/lib/attachment-qa"
import { QaPanel, type Options, type Mode } from "./AttachmentQa"

const action = "inline-flex items-center gap-1 rounded-md px-2 py-1 hover:bg-muted"

// Keep the ordinary form mounted (including its undo stack) and inert. The panel
// is a sibling, so no keyboard, clipboard or submit path reaches that form.
export function useAttachmentQa(options: Options) {
  const { owner, files, scope, blocked, hasReferences, members, policy } = options
  const api = window.api.file?.attachmentQa
  const previous = useRef({ owner, files })
  useLayoutEffect(() => {
    if (owner === previous.current.owner) releaseQaImports(previous.current.files, files)
    previous.current = { owner, files }
  }, [owner, files])

  const [opened, setOpened] = useState<{ key: string; mode: Mode; files: typeof files }>()
  const enabled = api && scope?.fairText && scope.entry && scope.entry !== "bot-new"
  const key =
    enabled &&
    JSON.stringify([
      owner,
      scope,
      blocked,
      hasReferences,
      policy,
      members?.map((member) => [member.id, member.name, member.modelRef])
    ])
  const active =
    !!opened &&
    key === opened.key &&
    files.length === opened.files.length &&
    files.every((file, i) => file === opened.files[i])
  if (opened && !active) setOpened(undefined)
  useLayoutEffect(() => {
    if (!active) return
    // A credential or endpoint edit may leave the public model catalog identical.
    const reset = () => setOpened(undefined)
    const offAccount = window.api.models.onUserInfoChanged(reset)
    const offModel = window.api.models.onChanged(reset)
    return () => {
      offAccount()
      offModel()
    }
  }, [active])

  if (!enabled || !key) return { active: false }
  const open = (mode: Mode) => setOpened({ key, mode, files })
  const trigger = (
    <div className="flex flex-wrap items-center gap-1 text-xs">
      <button
        type="button"
        aria-label="附件问答"
        className={action + " bg-muted font-medium"}
        onClick={() => open("draft")}
      >
        <FileQuestion size={14} />
        附件问答
      </button>
      <button
        type="button"
        aria-label="附件问答历史"
        className={action + " text-muted-foreground"}
        onClick={() => open("history")}
      >
        <History size={14} />
        问答历史
      </button>
    </div>
  )
  const panel = active && (
    <QaPanel
      {...options}
      api={api}
      scope={scope}
      initial={opened.mode}
      end={() => setOpened(undefined)}
    />
  )
  return { active, trigger, panel }
}
