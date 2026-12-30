import { type ReactElement, useState } from "react"
import { Check, Plus } from "lucide-react"
import type { BotClient } from "../../../../shared/bots/contracts"
import { DEFAULT_BUSINESS_ROLES, MAX_BUSINESS_ROLES, MAX_BUSINESS_ROLE_LENGTH, validBusinessRole } from "../../../../shared/bots/im-mentions"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { botErrorMessage } from "@/lib/bot-error-message"
import { notifyImMemberRoles } from "@/lib/bot-im-speakers"

interface EditorProps {
  name: string
  businessRoles?: string[]
  availableRoles?: string[]
  onSave(roles: string[]): void | Promise<void>
  children: ReactElement
}

interface Props extends Omit<EditorProps, "onSave"> {
  client: BotClient
  bindingId: string
  bindingVersion: number
  memberRef: string
  onSaved?(roles: string[], availableRoles?: string[]): void
}

/** The directory owns identity. This editor only saves this binding's local labels. */
export function ImMemberRoleEditor({ client, bindingId, bindingVersion, memberRef, onSaved, ...props }: Props) {
  const save = async (next: string[]) => {
    if (!client.im?.setMemberRoles) throw new Error("当前版本不支持编辑群角色。")
    const result = await client.im.setMemberRoles(bindingId, bindingVersion, memberRef, next)
    const saved = Array.isArray(result) ? result : result.businessRoles
    notifyImMemberRoles(bindingId, bindingVersion, memberRef, saved)
    onSaved?.(saved, Array.isArray(result) ? undefined : result.availableRoles)
  }
  return <MemberRolePicker {...props} onSave={save} />
}

export function MemberRolePicker({ children, ...props }: EditorProps) {
  const [open, setOpen] = useState(false)
  return <Popover modal open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>{children}</PopoverTrigger>
    {open && <RoleOptions {...props} close={() => setOpen(false)} />}
  </Popover>
}

function RoleOptions({
  name, businessRoles = [], availableRoles = [], onSave, close
}: Omit<EditorProps, "children"> & { close(): void }) {
  const [roles, setRoles] = useState(businessRoles)
  const [custom, setCustom] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const choices = [...new Set([...DEFAULT_BUSINESS_ROLES, ...businessRoles, ...roles, ...availableRoles])]
  const full = roles.length >= MAX_BUSINESS_ROLES
  const value = custom.trim()
  const add = () => {
    if (!value || full || busy) return
    if (!validBusinessRole(value)) return setError("角色名称不能含控制字符或尖括号。")
    if (!roles.includes(value)) setRoles([...roles, value])
    setCustom("")
    setError("")
  }
  const save = async () => {
    if (busy) return
    const next = value && !roles.includes(value) ? [...roles, value] : roles
    if (!next.every(validBusinessRole)) return setError("角色名称不能含控制字符或尖括号。")
    setBusy(true)
    try {
      await onSave(next)
      close()
    } catch (cause) {
      setError(botErrorMessage(cause, "角色未保存，请重试。"))
      setBusy(false)
    }
  }
  return <PopoverContent data-bot-settings
    aria-label={name + "的业务角色"} align="end" sideOffset={6} collisionPadding={12}
    onEscapeKeyDown={event => {
      if (event.isComposing || busy || custom) {
        event.preventDefault()
        if (!event.isComposing && !busy) setCustom("")
      }
    }}
    onInteractOutside={event => { if (busy) event.preventDefault() }}
    style={{ backgroundColor: "var(--bot-elevated, var(--background-elevated, var(--background)))" }}
    className="z-[80] text-foreground border-foreground/10 max-h-[var(--radix-popover-content-available-height)] w-[min(280px,calc(100vw-24px))] overflow-y-auto overscroll-contain rounded-2xl p-3.5 text-[13px]">
    <div className="flex items-center justify-between gap-2">
      <strong className="truncate text-sm font-semibold" title={name}>{name}</strong>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">业务角色 · {roles.length}/{MAX_BUSINESS_ROLES}</span>
    </div>
    <div role="group" aria-label="业务角色" className="my-3 flex max-h-44 flex-wrap gap-1.5 overflow-auto overscroll-contain">
      {choices.map(role => {
        const active = roles.includes(role)
        return <button key={role} type="button" aria-pressed={active} disabled={busy || (full && !active)}
          onClick={() => { setError(""); setRoles(active ? roles.filter(item => item !== role) : [...roles, role]) }}
          className="inline-flex min-h-7 max-w-full items-center gap-1 rounded-full border border-foreground/10 px-2.5 py-1 text-xs text-muted-foreground hover:bg-foreground/5 focus-visible:outline-offset-[-2px] disabled:opacity-50 aria-pressed:border-foreground/20 aria-pressed:bg-foreground/[0.07] aria-pressed:text-foreground">
          {active && <Check size={12} aria-hidden className="shrink-0" />}
          <span className="wrap-anywhere">{role}</span>
        </button>
      })}
    </div>
    <div className="flex items-center rounded-lg border border-foreground/10 px-2.5 focus-within:border-foreground/40">
      <input type="text" aria-label="自定义角色" placeholder={full ? "已达角色上限" : "自定义角色"}
        className="min-w-0 flex-1 bg-transparent py-2 outline-none"
        value={custom} onChange={event => setCustom(event.target.value)} disabled={busy || (full && !custom)}
        autoComplete="off" maxLength={MAX_BUSINESS_ROLE_LENGTH}
        onKeyDown={event => {
          if (event.key !== "Enter" || event.nativeEvent.isComposing || event.keyCode === 229) return
          event.preventDefault()
          add()
        }} />
      <button type="button" disabled={!value || busy || full} className="rounded p-1 disabled:opacity-40 enabled:hover:bg-foreground/5"
        aria-label="添加自定义角色" onClick={add}><Plus size={15} /></button>
    </div>
    {error && <p role="alert" className="mt-2 wrap-anywhere text-xs text-destructive">{error}</p>}
    <div className="mt-3 flex items-center justify-end gap-2">
      <button type="button" className="rounded-lg px-2.5 py-1.5 hover:bg-foreground/5" disabled={busy} onClick={close}>取消</button>
      <button type="button" className="rounded-lg bg-foreground px-3 py-1.5 font-medium text-background disabled:opacity-50"
        disabled={busy || (full && !!value && !roles.includes(value))} onClick={() => void save()}>{busy ? "保存中…" : "保存"}</button>
    </div>
  </PopoverContent>
}
