import { useMemo, useState } from "react"
import type { UserOption } from "../user-directory/UserPicker"
import { prepareCandidates } from "@/lib/create-zhaohu-group"
import { MAX_GROUP_INVITEES, type ZhaohuGroupCandidate } from "../../../../shared/bots/im-create-group"

export function useGroupInvitees(candidates?: ZhaohuGroupCandidate[]) {
  const directory = useMemo(() => prepareCandidates(candidates), [candidates])
  const [selected, setSelected] = useState<(UserOption & { businessRoles?: string[] })[]>(() =>
    directory.candidates.filter(person => person.selected)
  )
  const scopes = new Set(selected.flatMap(person => person.directoryScope ? [person.directoryScope] : []))
  const [directoryScope] = scopes
  return {
    directory, selected, setSelected,
    setRoles(openId: string, businessRoles: string[]) {
      setSelected(users => users.map(user => user.openId === openId ? { ...user, businessRoles } : user))
    },
    mixed: scopes.size > 1,
    invalid: scopes.size > 1 || selected.length > MAX_GROUP_INVITEES,
    input: {
      members: selected.map(({ openId, name, businessRoles }) => ({
        openId, name, ...(businessRoles?.length ? { businessRoles } : {})
      })),
      ...(directoryScope ? { directoryScope } : {})
    }
  }
}

/** Radix dismisses on document capture before the search input can clear itself. */
export function handleDirectoryEscape(event: KeyboardEvent) {
  const input = event.target
  if (input instanceof HTMLInputElement && input.matches(".directory-picker input, [data-member-search]") &&
      (input.value || event.isComposing || input.dataset.composing === "true"))
    event.preventDefault()
}
