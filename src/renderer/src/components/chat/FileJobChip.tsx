import type { ComposerFileJobs, ComposerFileRow } from "@/lib/composer-file-jobs"

export function FileJobChip({ job, controller, onReselect }: {
  job: ComposerFileRow
  controller: Pick<ComposerFileJobs, "cancel" | "retry" | "remove">
  onReselect: (id: string) => void
}) {
  const active = job.state === "waiting" || job.state === "reading"
  return <li className="flex items-center gap-1.5 rounded-md bg-muted/50 px-2 py-1 text-xs">
    <span className="max-w-40 truncate" title={job.filename}>{job.filename}</span>
    <span role="status" className="text-muted-foreground">{job.state === "waiting" ? "等待处理" :
      job.state === "reading" ? "读取或解析中" : job.state === "saving" ? "正在保存到草稿" : job.error}</span>
    {active ? <button type="button" aria-label={`取消读取 ${job.filename}`} onClick={() => controller.cancel(job.id)}>取消</button> :
      job.state !== "saving" && <>{job.canRetry &&
        <button type="button" aria-label={`重试 ${job.filename}`} onClick={() => void controller.retry(job.id)}>重试</button>}
        {job.receiptToken ? <button type="button" aria-label={`从本草稿移除 ${job.filename}`}
          onClick={() => controller.remove(job.id)}>从本草稿移除</button> : <>
          <button type="button" aria-label={`重新选择 ${job.filename}`} onClick={() => onReselect(job.id)}>重新选择</button>
          <button type="button" aria-label={`移除附件 ${job.filename}`} onClick={() => controller.remove(job.id)}>移除</button>
        </>}</>}
  </li>
}
