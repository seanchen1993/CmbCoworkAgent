import type React from "react"
import { useEffect, useState } from "react"
import type { MarketItem } from "../../../api/market"
import { buildUploaderIdCandidates } from "../../../../../shared/market-item-visibility"
import { formatTopUserOrgName } from "../../dashboard/use-dashboard"

export interface UploaderProfile {
  sapId: string
  userName: string
  orgName: string
  upperOrgLv0?: string
  upperOrgLv1?: string
}

export function useMarketUploaderProfiles(ids: string[], reloadToken?: number) {
  const [profiles, setProfiles] = useState(() => new Map<string, UploaderProfile>())
  useEffect(() => {
    let active = true
    const rawIds = [...new Set(ids.map((id) => id?.trim()).filter(Boolean))]
    async function load() {
      const next = new Map<string, UploaderProfile>()
      if (rawIds.length && window.api?.dashboard?.userProfiles) {
        const candidates = rawIds.map((id) => buildUploaderIdCandidates(id))
        const response = await window.api.dashboard.userProfiles([...new Set(candidates.flat())], {
          family: "customize-market"
        })
        if (!active) return
        if (!response.success || !response.data)
          throw new Error(response.error || "获取上传者信息失败")
        const users = response.data.filter((user) => user?.sapId?.trim())
        const exact = new Map(users.map((user) => [user.sapId.trim(), user]))
        rawIds.forEach((id, index) => {
          const aliases = candidates[index]
          const exactId = aliases.find((alias) => exact.has(alias))
          // Older directory records can embed the account number in a longer identifier.
          const user = exactId
            ? exact.get(exactId)
            : users.find((u) => aliases.some((alias) => u.sapId.includes(alias)))
          if (user)
            next.set(id, {
              ...user,
              orgName: formatTopUserOrgName(
                user.orgName || "",
                user.upperOrgLv1 || "",
                user.upperOrgLv0 || ""
              )
            })
        })
      }
      if (active) setProfiles(next)
    }
    void load().catch((error) => {
      if (!active) return
      console.warn("[MarketPanel] Failed to load uploader profiles:", error)
      setProfiles(new Map())
    })
    return () => {
      active = false
    }
  }, [ids, reloadToken])
  return profiles
}

export function getOrgSkillUploaderProfile(item: MarketItem): UploaderProfile | null {
  const rawUserId = item.user_id?.trim()
  const managerName = item.managerName?.trim()
  const managerDepartment = item.managerDepartment?.trim()
  if (!rawUserId && !managerName && !managerDepartment) return null

  return {
    sapId: rawUserId || "—",
    userName: managerName || "未知用户",
    orgName: managerDepartment || "—"
  }
}

export function renderUploaderProfile(
  profile: UploaderProfile | null,
  fallbackUserId?: string,
  options: { multiline?: boolean } = {}
): React.ReactNode {
  const { multiline = false } = options
  if (!profile) {
    return (
      <span
        className={
          multiline ? "min-w-0 whitespace-normal break-all leading-relaxed" : "min-w-0 truncate"
        }
      >
        {fallbackUserId || "—"}
      </span>
    )
  }
  const target = profile
  const userName = target.userName || "未知用户"
  const sapId = target.sapId || "—"
  const orgName = target.orgName || "—"

  if (multiline) {
    return (
      <span className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1 gap-y-0.5 whitespace-normal leading-relaxed">
        <span className="min-w-0 break-words">{userName}</span>
        <span className="break-all text-muted-foreground">（{sapId}）</span>
        <span className="min-w-0 break-words text-muted-foreground">{orgName}</span>
      </span>
    )
  }

  return (
    <span className="flex w-0 min-w-0 max-w-full flex-1 items-center gap-1 overflow-hidden">
      <span className="min-w-0 truncate">{userName}</span>
      <span className="min-w-0 shrink truncate text-muted-foreground">（{sapId}）</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{orgName}</span>
    </span>
  )
}
