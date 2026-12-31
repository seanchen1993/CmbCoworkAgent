import { ImMemberRoleEditor } from "./ImMemberRoleEditor"
import { ImMemberAvatar } from "./ImMemberAvatar"
import { useImSpeaker, type SpeakerScope } from "./use-im-speakers"

export function ImMessageSpeaker({ scope, id, previousId, feed = false }: {
  scope: SpeakerScope
  id: string
  previousId?: string
  feed?: boolean
}) {
  const speaker = useImSpeaker(scope, id)
  const previous = useImSpeaker(scope, previousId)
  if (!scope || !speaker) return feed ? <span>群成员</span> : null
  if (speaker.kind === "app")
    return previous?.kind === "app" && previous.name === speaker.name ? null : <span className="bot-im-app-author">{speaker.name}</span>

  const { memberRef, name, nickname, businessRoles = [] } = speaker
  const atMessage = speaker.messageRoles ?? businessRoles
  // Equal display names do not establish identity. A new session always gets a heading.
  if (memberRef && previous?.kind === "member" && previous.memberRef === memberRef &&
      JSON.stringify(previous.messageRoles ?? previous.businessRoles ?? []) === JSON.stringify(atMessage))
    return <span className="bot-im-speaker" data-continuation="true"><span className="sr-only">{name}</span></span>

  const title = [name, nickname !== name && nickname, ...atMessage].filter(Boolean).join(" · ") +
    (JSON.stringify(atMessage) !== JSON.stringify(businessRoles)
      ? "\n当前角色：" + (businessRoles.join("、") || "未标记") : "")
  const label = <>
    <ImMemberAvatar name={name} memberRef={memberRef} size={26} />
    <span className="bot-im-speaker-name">{name}</span>
    {atMessage.slice(0, 2).map(role =>
      <span key={role} className="bot-im-speaker-role">{role}</span>)}
    {atMessage.length > 2 && <span className="text-[11px] tabular-nums">+{atMessage.length - 2}</span>}
  </>
  return <div className="bot-im-speaker">
    {memberRef && scope.connected && scope.client.im?.setMemberRoles
      ? <ImMemberRoleEditor key={JSON.stringify([scope.bindingId, scope.bindingVersion, memberRef])}
          client={scope.client} bindingId={scope.bindingId} bindingVersion={scope.bindingVersion}
          name={name} memberRef={memberRef} businessRoles={businessRoles}>
          <button type="button" className="bot-im-speaker-label" title={title}
            aria-label={`编辑${name}的角色${businessRoles.length ? "，" + businessRoles.join("、") : ""}`}>
            {label}
          </button>
        </ImMemberRoleEditor>
      : <span className="bot-im-speaker-label" title={title}>{label}</span>}
  </div>
}

export function ImWorkRequester({ scope, eventId }: { scope: SpeakerScope; eventId: string }) {
  const sender = useImSpeaker(scope, "event-" + eventId)
  if (sender?.kind !== "member") return null
  return <><span className="inline-block max-w-[42%] truncate align-bottom" title={sender.name}>{sender.name}</span>交办 · </>
}
