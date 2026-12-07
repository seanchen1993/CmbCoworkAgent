import { useEffect, useRef, useState } from "react"
import { UsersRound } from "lucide-react"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip"
import type { RequirementDetail } from "@/api/leanstar-requirements"

type Person = {
  id: string
  name: string
  role: string
}

const AVATAR_TONES = [
  "bg-blue-500",
  "bg-cyan-500",
  "bg-orange-500",
  "bg-emerald-500",
  "bg-violet-500"
]

function PersonRow({ person, index }: { person: Person; index: number }): React.JSX.Element {
  return (
    <div className="flex min-w-0 items-center gap-2 py-1.5 text-xs">
      <Avatar className="size-5 shrink-0">
        <AvatarFallback
          className={`${AVATAR_TONES[index % AVATAR_TONES.length]} text-[9px] text-white`}
        >
          {person.name.slice(0, 1)}
        </AvatarFallback>
      </Avatar>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span
          className="max-w-[55%] shrink-0 truncate font-medium text-foreground"
          title={person.name}
        >
          {person.name}
        </span>
        <span className="min-w-0 truncate text-muted-foreground" title={person.id || "暂无"}>
          {person.id || "暂无"}
        </span>
      </span>
      <span className="shrink-0 text-muted-foreground">{person.role}</span>
    </div>
  )
}

export function RequirementSpacePeople({
  detail
}: {
  detail: RequirementDetail | null
}): React.JSX.Element | null {
  const [open, setOpen] = useState(false)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const clearCloseTimer = (): void => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
    closeTimerRef.current = null
  }
  const show = (): void => {
    clearCloseTimer()
    setOpen(true)
  }
  const hide = (): void => {
    clearCloseTimer()
    closeTimerRef.current = setTimeout(() => setOpen(false), 100)
  }
  useEffect(() => clearCloseTimer, [])

  if (!detail) return null
  const primaryPeople: Person[] = []
  if (detail.creatorName || detail.creatorId) {
    primaryPeople.push({
      name: detail.creatorName?.trim() || "姓名暂无",
      id: detail.creatorId?.trim() || "",
      role: "创建人"
    })
  }
  if (detail.ownerName || detail.ownerId) {
    primaryPeople.push({
      name: detail.ownerName?.trim() || "姓名暂无",
      id: detail.ownerId?.trim() || "",
      role: "负责人"
    })
  }
  const participants: Person[] = (detail.participants ?? []).map((participant) => ({
    name: participant.userName?.trim() || "姓名暂无",
    id: participant.userId?.trim() || "",
    role: "参与人"
  }))
  const people = [...primaryPeople, ...participants]
  const organizations = detail.implementDevopsOrgs ?? []
  const seen = new Set<string>()
  const avatars = people.filter((person) => {
    const key = person.id || person.name
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`查看需求相关人员与实施开发组，${avatars.length}位用户`}
          onPointerEnter={show}
          onPointerLeave={hide}
          onFocus={show}
          onBlur={hide}
          className="flex shrink-0 items-center pl-2 outline-none focus-visible:rounded-md focus-visible:ring-2 focus-visible:ring-ring"
        >
          {avatars.slice(0, 5).map((person, index) => (
            <Avatar
              key={person.id || person.name}
              className="-ml-2 size-6 border-2 border-background-elevated"
            >
              <AvatarFallback
                className={`${AVATAR_TONES[index % AVATAR_TONES.length]} text-[10px] text-white`}
              >
                {person.name.slice(0, 1)}
              </AvatarFallback>
            </Avatar>
          ))}
          {avatars.length > 5 ? (
            <span className="-ml-1 rounded-full border-2 border-background-elevated bg-muted px-1 text-[10px] text-muted-foreground">
              +{avatars.length - 5}
            </span>
          ) : null}
          {avatars.length === 0 ? (
            <span className="text-xs text-muted-foreground">相关用户</span>
          ) : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="end"
        className="z-[80] max-h-[min(70vh,420px)] w-80 overflow-y-auto p-3"
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={show}
        onPointerLeave={hide}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold text-foreground">相关用户 · {avatars.length}</div>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  tabIndex={0}
                  aria-label="一键拉群，敬请期待"
                  className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <button
                    type="button"
                    disabled
                    aria-label="一键拉群"
                    className="pointer-events-none flex h-7 items-center gap-1 rounded-md bg-muted px-2 text-[11px] text-muted-foreground opacity-60"
                  >
                    <UsersRound className="size-3.5" />
                    一键拉群
                  </button>
                </span>
              </TooltipTrigger>
              <TooltipContent side="top" className="z-[90]">
                敬请期待
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
        {primaryPeople.map((person, index) => (
          <PersonRow key={`${person.role}-${person.id}-${index}`} person={person} index={index} />
        ))}
        <div className="mt-2 border-t border-border/70 pt-2">
          <div className="mb-1 text-xs font-semibold text-foreground">
            参与人 · {participants.length}
          </div>
          <p className="mb-2 text-[11px] text-muted-foreground">参与需求讨论与推进的相关人员</p>
          {participants.length > 0 ? (
            participants.map((person, index) => (
              <PersonRow
                key={`${person.role}-${person.id}-${index}`}
                person={person}
                index={primaryPeople.length + index}
              />
            ))
          ) : (
            <p className="py-2 text-xs leading-5 text-muted-foreground">
              暂未添加参与人，可联系需求负责人在精益平台添加。
            </p>
          )}
        </div>
        {organizations.length > 0 ? (
          <div className="mt-2 border-t border-border/70 pt-2">
            <div className="mb-1 text-xs font-semibold text-foreground">
              实施开发组 · {organizations.length}
            </div>
            {organizations.map((organization, index) => (
              <div
                key={`${organization.implementDevopsOrgId || "org"}-${index}`}
                className="py-1 text-xs"
              >
                <div className="font-medium text-foreground">
                  {organization.implementDevopsOrgName || "名称暂无"}
                </div>
                {organization.implementDevopsOrgId ? (
                  <div className="text-muted-foreground">
                    组织编号：{organization.implementDevopsOrgId}
                  </div>
                ) : null}
                {organization.implementParentOrgName ? (
                  <div className="text-muted-foreground">
                    上级组织：{organization.implementParentOrgName}
                  </div>
                ) : null}
                {organization.pathName ? (
                  <div className="break-all text-muted-foreground">
                    组织路径：{organization.pathName}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  )
}
