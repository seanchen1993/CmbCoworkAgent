import { useId, useState, type ReactNode } from "react"
import { BookOpen, Brain, ChevronDown, FileText, Search, type LucideIcon } from "lucide-react"
import type { TemplateMemory } from "../../../../shared/bots/templates"
import { TemplatePagination } from "./BotTemplateContents"

function PreviewDisclosure({
  label,
  count,
  icon: Icon,
  children
}: {
  label: string
  count?: string
  icon: LucideIcon
  children: ReactNode
}) {
  return (
    <details className="group rounded-xl border bg-background-elevated">
      <summary className="flex cursor-pointer list-none items-center gap-2.5 rounded-xl px-4 py-3 font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
        <Icon aria-hidden size={16} className="shrink-0 text-muted-foreground" />
        {label}
        {count && <span className="text-xs font-normal text-muted-foreground">{count}</span>}
        <ChevronDown
          aria-hidden
          size={15}
          className="ml-auto shrink-0 text-muted-foreground group-open:rotate-180"
        />
      </summary>
      <div className="mx-4 border-t">{children}</div>
    </details>
  )
}

export function PreviewInstructions({ text }: { text: string }) {
  return (
    <PreviewDisclosure label="Bot 职责" icon={BookOpen}>
      <div
        role="region"
        aria-label="职责正文"
        tabIndex={0}
        className="max-h-[min(20rem,45vh)] overflow-y-auto rounded-sm py-3 pr-2 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <p className="max-w-[52rem] whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">
          {text}
        </p>
      </div>
    </PreviewDisclosure>
  )
}

export function SharedMemories({
  items,
  disabled
}: {
  items?: TemplateMemory[]
  disabled: boolean
}) {
  if (!items?.length) return null
  return (
    <PreviewDisclosure label="随附记忆" count={items.length + " 条"} icon={Brain}>
      {disabled && (
        <p className="pt-3 text-xs text-muted-foreground">
          长期记忆已关闭，安装后开启才会使用这些记忆。
        </p>
      )}
      <div
        role="region"
        aria-label="记忆内容"
        tabIndex={0}
        className="max-h-[min(20rem,45vh)] overflow-y-auto rounded-sm pr-2 focus-visible:outline-2 focus-visible:outline-ring"
      >
        <ul className="divide-y [overflow-wrap:anywhere]">
          {items.map((item, index) => (
            <li key={index} className="py-3">
              <strong className="font-medium">{item.name}</strong>
              <p className="mt-1 max-w-[52rem] whitespace-pre-wrap leading-relaxed">
                {item.content}
              </p>
            </li>
          ))}
        </ul>
      </div>
    </PreviewDisclosure>
  )
}

const filesPerPage = 6

export function PreviewFiles({ files }: { files: string[] }) {
  const headingId = useId()
  const [query, setQuery] = useState("")
  const [page, setPage] = useState(0)
  const searchable = files.length > filesPerPage
  const term = searchable ? query.trim().toLowerCase() : ""
  const matches = term ? files.filter((path) => path.toLowerCase().includes(term)) : files
  const pages = Math.ceil(matches.length / filesPerPage)
  const currentPage = Math.min(page, Math.max(0, pages - 1))
  const offset = currentPage * filesPerPage
  return (
    <section aria-labelledby={headingId} className="rounded-xl border bg-background-elevated px-4">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
        <h3 id={headingId} className="font-medium">
          随附资料{" "}
          <span className="ml-1.5 text-xs font-normal text-muted-foreground">
            {files.length} 份
          </span>
        </h3>
        {searchable && (
          <label className="flex min-w-0 w-full items-center gap-2 rounded-lg border px-2.5 py-1.5 text-muted-foreground focus-within:border-ring sm:w-60">
            <Search aria-hidden size={14} className="shrink-0" />
            <input
              type="search"
              aria-label="搜索随附资料"
              placeholder="搜索文件名或目录"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value)
                setPage(0)
              }}
              className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none"
            />
          </label>
        )}
      </div>
      {matches.length ? (
        <ul className="max-h-[min(25rem,55vh)] divide-y overflow-y-auto border-t">
          {matches.slice(offset, offset + filesPerPage).map((path) => {
            const split = path.lastIndexOf("/")
            return (
              <li key={path} className="flex items-start gap-2.5 py-2">
                <FileText aria-hidden size={16} className="mt-0.5 shrink-0 text-muted-foreground" />
                <div className="min-w-0 [overflow-wrap:anywhere]">
                  <span className="block">{path.slice(split + 1)}</span>
                  {split > 0 && (
                    <span className="block text-xs text-muted-foreground">
                      {path.slice(0, split)}
                    </span>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      ) : (
        <p role="status" className="border-t py-6 text-center text-sm text-muted-foreground">
          没有找到匹配的资料
        </p>
      )}
      {searchable && matches.length > 0 && (
        <div className="flex min-h-10 items-center justify-between gap-2 border-t text-xs text-muted-foreground">
          <span role="status">
            {term
              ? `找到 ${matches.length} 份`
              : `显示 ${offset + 1}–${Math.min(offset + filesPerPage, matches.length)} 份`}
          </span>
          {pages > 1 && (
            <TemplatePagination
              label="随附资料分页"
              page={currentPage}
              pages={pages}
              onPage={setPage}
            />
          )}
        </div>
      )}
    </section>
  )
}
