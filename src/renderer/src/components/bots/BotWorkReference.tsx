import { CornerDownRight, Reply, X } from "lucide-react"
import type { BotWorkReference } from "../../../../shared/bots/work-reference"
import type { BotWorkSummary } from "../../../../shared/bots/work"
import { canReferenceWork } from "@/lib/bot-work-receipt"
export { canReferenceWork } from "@/lib/bot-work-receipt"

export type ReferenceWork = (work: BotWorkSummary, sourceMessageId?: string) => void

export function ReferenceWorkButton({ work, onReference, projectMainThreadId }: {
  work: BotWorkSummary
  onReference?: ReferenceWork
  projectMainThreadId?: string
}) {
  if (!onReference || !canReferenceWork(work, projectMainThreadId)) return null
  return <WorkReferenceAction title={work.title} onReference={() => onReference(work)} />
}

export function WorkReferenceAction({ title, onReference }: { title: string; onReference(): void }) {
  return (
    <button className="bot-reference-action" type="button" title="在主对话中引用"
      aria-label={`引用任务：${title}`} onClick={onReference}>
      <Reply size={15} aria-hidden="true" />
    </button>
  )
}

export function WorkReferenceChip({ reference, onClear, disabled }: {
  reference: BotWorkReference
  onClear(): void
  disabled?: boolean
}) {
  return (
    <div className="bot-work-reference" role="group" aria-label="引用的任务">
      <CornerDownRight size={15} aria-hidden="true" />
      <span>引用任务</span>
      <strong title={reference.title}>{reference.title}</strong>
      <button type="button" className="bot-icon-button" aria-label="取消引用任务" title="取消引用任务"
        disabled={disabled} onClick={onClear}><X size={15} aria-hidden="true" /></button>
    </div>
  )
}
