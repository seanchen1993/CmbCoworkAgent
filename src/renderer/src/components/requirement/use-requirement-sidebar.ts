import { SidebarDirectory } from "@/lib/chat-sidebar-directory"
import { useSidebarDirectory } from "@/lib/use-chat-sidebar"

let directory: SidebarDirectory | undefined

export function useRequirementSidebar(currentId: string | null) {
  const api = window.api.requirements
  return useSidebarDirectory(
    (directory ??= new SidebarDirectory(
      {
        sidebarPage: api.sidebarPage,
        sidebarPreferences: async () => ({
          session: await api.sidebarSession(),
          temporary: true,
          revision: 0,
          sort: "created",
          pins: []
        })
      },
      true
    )),
    true,
    currentId
  )
}
