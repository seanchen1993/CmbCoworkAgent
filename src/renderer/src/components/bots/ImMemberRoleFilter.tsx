/** Only offer roles that have been assigned in this group. */
export function ImMemberRoleFilter({ roles, value, onChange }: {
  roles: readonly string[]
  value: string
  onChange(role: string): void
}) {
  if (!roles.length && !value) return null
  return <div role="group" aria-label="按业务角色筛选"
    className="flex max-h-16 shrink-0 flex-wrap gap-1 overflow-y-auto overscroll-contain py-0.5">
    {[...new Set(["", ...roles, value])].map(role =>
      <button key={role} type="button" aria-pressed={value === role}
        onClick={() => { if (role !== value) onChange(role) }}
        className="max-w-full rounded-full px-2 py-1 text-xs wrap-anywhere text-muted-foreground hover:text-foreground focus-visible:outline-offset-[-2px] aria-pressed:bg-foreground/[0.07] aria-pressed:font-medium aria-pressed:text-foreground">
        {role || "全部"}
      </button>)}
  </div>
}
