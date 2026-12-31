import { ChevronDown, Plus } from "lucide-react"
import { MemberRolePicker } from "./ImMemberRoleEditor"
import { UserPicker } from "../user-directory/UserPicker"
import { MAX_GROUP_INVITEES } from "../../../../shared/bots/im-create-group"
import type { useGroupInvitees } from "./use-group-invitees"

export function ZhaohuGroupMembers({ invitees, disabled }: {
  invitees: ReturnType<typeof useGroupInvitees>
  disabled: boolean
}) {
  const { directory: { candidates, invalid }, selected, setSelected, mixed } = invitees
  const byId = new Map(selected.map(person => [person.openId, person.businessRoles ?? []]))
  const availableRoles = [...new Set(selected.flatMap(person => person.businessRoles ?? []))]
  return (
    <div className="min-w-0">
      <UserPicker label="群成员" hint="你将成为群主，@CMBDevClaw Bot 自动入群。也可以建群后再邀请成员。"
        candidates={candidates} value={selected} onChange={setSelected} max={MAX_GROUP_INVITEES}
        disabled={disabled} excludeSelf excludeRobot clearOnSelect
        selectedAction={user => {
          const roles = byId.get(user.openId) ?? []
          return <MemberRolePicker name={user.name} businessRoles={roles} availableRoles={availableRoles}
            onSave={next => invitees.setRoles(user.openId, next)}>
            <button type="button" className="directory-add-role" disabled={disabled}
              aria-label={`设置 ${user.name} ${user.employeeId ?? ""} 的角色`}
              title={roles.join("、") || "添加业务角色"} data-assigned={!!roles.length}>
              {!roles.length && <Plus size={13} aria-hidden />}
              <span>{roles.length ? roles.slice(0, 2).join("、") : "添加角色"}</span>
              {roles.length > 2 && <span>+{roles.length - 2}</span>}
              {!!roles.length && <ChevronDown size={13} aria-hidden />}
            </button>
          </MemberRolePicker>
        }} />
      {!!selected.length && <p className="mt-1 text-xs text-muted-foreground">业务角色仅在本机的当前群聊生效。</p>}
      {!!invalid.length && (
        <p role="alert" className="mt-1 break-all text-xs text-destructive">
          {invalid.slice(0, 3).map(member => member.name || "未命名").join("、")}
          {invalid.length > 3 && "等"}共 {invalid.length} 位的姓名或 OpenID 无效，无法邀请。
        </p>
      )}
      {mixed && <p role="alert" className="mt-1 text-xs text-destructive">
        登录账号或招乎环境已变化，请清空已选成员后重新选择。
      </p>}
    </div>
  )
}
