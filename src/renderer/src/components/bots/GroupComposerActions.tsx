import { ArrowUp, Loader2, Square } from "lucide-react"

export interface GroupExecution {
  label: string
  status?: string
  stopping: boolean
  stop(): Promise<void>
}

export function GroupStopButton({ execution }: { execution: GroupExecution }) {
  const label = execution.stopping ? "正在停止…" : execution.label
  return (
    <>
      {execution.status && <span className="sr-only" role="status">{execution.stopping ? label : execution.status}</span>}
      <button type="button" className="bot-group-stop" aria-label={label} title={label}
        disabled={execution.stopping} onClick={() => void execution.stop()}>
        {execution.stopping ? <Loader2 size={16} className="animate-spin" /> : <Square size={12} fill="currentColor" />}
      </button>
    </>
  )
}

export function GroupComposerActions({
  execution, hasContent, canSend, sending, label
}: {
  execution?: GroupExecution
  hasContent: boolean
  canSend: boolean
  sending: boolean
  label: string
}) {
  return (
    <div className="bot-group-composer-actions">
      {(!execution || hasContent) && (
        <button className="bot-group-send" type="submit" aria-label={label} title={label} disabled={!canSend}>
          {sending ? <Loader2 size={17} className="animate-spin" /> : <ArrowUp size={20} strokeWidth={1.75} />}
        </button>
      )}
      {execution && <GroupStopButton execution={execution} />}
    </div>
  )
}
