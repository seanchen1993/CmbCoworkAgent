import { useCallback, useState } from "react"
import {
  defaultZhaohuOpening,
  MAX_GROUP_OPENING,
  type CreateZhaohuGroupOptions
} from "../../../../shared/bots/im-create-group"

export function useZhaohuGroupDraft(
  botName: string,
  options: Pick<CreateZhaohuGroupOptions, "groupName" | "openingMessage" | "source">,
  topic?: string
) {
  const [name, setName] = useState(options.groupName ?? "")
  const [welcome, setWelcome] = useState(options.openingMessage !== false)
  const [edited, setEdited] = useState(
    typeof options.openingMessage === "string" ? options.openingMessage : undefined
  )
  const reset = useCallback(() => {
    setName(options.groupName ?? "")
    setWelcome(options.openingMessage !== false)
    setEdited(typeof options.openingMessage === "string" ? options.openingMessage : undefined)
  }, [options.groupName, options.openingMessage])
  const subject = topic ?? (!options.source && name === options.groupName ? "" : name.trim())
  const opening = edited ?? defaultZhaohuOpening(botName, subject, options.source?.type)
  const invalidOpening = welcome && (!opening.trim() || opening.trim().length > MAX_GROUP_OPENING)
  const invalid = !name.trim() || name.trim().length > 100 || invalidOpening
  return {
    reset,
    name,
    setName,
    welcome,
    setWelcome,
    edited,
    setEdited,
    opening,
    invalidOpening,
    invalid
  }
}

export type ZhaohuGroupDraft = ReturnType<typeof useZhaohuGroupDraft>
