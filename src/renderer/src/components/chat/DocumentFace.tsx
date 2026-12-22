import { File, FileCode2, FileSpreadsheet, FileText, Images } from "lucide-react"

export function DocumentFace({ filename, count, sent, infoOnly }: {
  filename: string; count: number; sent: boolean; infoOnly?: boolean
}) {
  const type = filename.match(/\.([\w]{1,10})$/)?.[1].toUpperCase() ?? "文件"
  const sheet = ["XLSX", "XLS", "CSV", "TSV"].includes(type)
  const code = ["HTML", "HTM", "JSON", "JSONL", "XML", "YAML", "YML"].includes(type)
  const Icon = sheet ? FileSpreadsheet : code ? FileCode2 : FileText
  const color = sheet ? "text-emerald-600 dark:text-emerald-400" : code
    ? "text-violet-600 dark:text-violet-400" : "text-blue-500 dark:text-blue-400"
  return sent ? <>
    <span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-muted/60">
      <Icon className={"size-5 " + color} strokeWidth={1.7} aria-hidden />
    </span>
    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
      <span className="truncate text-sm font-medium text-foreground" data-chat-search-text>{filename}</span>
      <span className="flex items-center gap-2 text-xs text-muted-foreground">
        {infoOnly ? "仅发文件名和大小" : type}{count > 0 && <span className="inline-flex items-center gap-1"><Images className="size-3" />{count}</span>}
      </span>
    </span>
  </> : <>
    {infoOnly ? (
      <span className="flex min-h-9 w-full items-center bg-muted/50 pl-1 pr-7 text-[11px] font-medium tracking-[-0.5px] text-foreground/80">
        仅发文件名和大小
      </span>
    ) : (
      <span className="grid h-[86px] w-full place-items-center bg-muted/50">
        <File className="size-6 text-muted-foreground" strokeWidth={1.5} aria-hidden />
      </span>
    )}
    <span className="flex h-8 w-full items-center gap-1.5 border-t border-border/50 px-2 text-xs">
      <Icon className={"size-3.5 shrink-0 " + color} strokeWidth={1.8} aria-hidden />
      <span className="truncate">{filename}</span>
    </span>
  </>
}
