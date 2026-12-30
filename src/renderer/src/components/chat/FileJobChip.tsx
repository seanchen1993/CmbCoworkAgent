import { LoaderCircle, X } from "lucide-react"
import type { ComposerFileJobs, ComposerFileRow } from "@/lib/composer-file-jobs"
import { DocumentFace } from "./DocumentFace"

export function FileJobChip({ job, controller, onReselect }: {
  job: ComposerFileRow
  controller: Pick<ComposerFileJobs, "cancel" | "retry" | "remove">
  onReselect: (id: string) => void
}) {
  const active = job.state === "waiting" || job.state === "reading"
  // Reserve the final tile's footprint on admission. Only the acknowledged
  // DraftAttachmentCard can expose a preview or remove the accepted file.
  if (active || job.state === "saving") {
    const status = job.state === "waiting" ? "等待处理" :
      job.state === "reading" ? "读取或解析中" : "正在保存到草稿"
    return (
      <li
        data-draft-attachment
        data-file-job-state={job.state}
        title={job.filename}
        className="relative flex w-[120px] max-w-full shrink-0 flex-col overflow-hidden rounded-xl border border-border/80 bg-background text-xs"
      >
        <DocumentFace filename={job.filename} count={0} sent={false} />
        <span
          role="status"
          className="absolute inset-x-0 top-[59px] flex items-center justify-center gap-1 text-[11px] text-muted-foreground"
        >
          <LoaderCircle aria-hidden className="size-3 motion-safe:animate-spin" />
          {status}
        </span>
        {active && (
          <button
            type="button"
            aria-label={`取消读取 ${job.filename}`}
            title="取消读取"
            onClick={() => controller.cancel(job.id)}
            className="absolute right-1 top-1 grid size-6 place-items-center rounded-full border border-border bg-background text-foreground shadow-sm hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X aria-hidden className="size-3.5" />
          </button>
        )}
      </li>
    )
  }

  return <li className="flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-1 text-xs">
    <span className="max-w-40 truncate" title={job.filename}>{job.filename}</span>
    <span role="status" className="text-muted-foreground">{job.error}</span>
    {job.canRetry &&
      <button type="button" aria-label={`重试 ${job.filename}`} onClick={() => void controller.retry(job.id)}>重试</button>}
    {job.receiptToken ? <button type="button" aria-label={`从本草稿移除 ${job.filename}`}
      onClick={() => controller.remove(job.id)}>从本草稿移除</button> : <>
      <button type="button" aria-label={`重新选择 ${job.filename}`} onClick={() => onReselect(job.id)}>重新选择</button>
      <button type="button" aria-label={`移除附件 ${job.filename}`} onClick={() => controller.remove(job.id)}>移除</button>
    </>}
  </li>
}
