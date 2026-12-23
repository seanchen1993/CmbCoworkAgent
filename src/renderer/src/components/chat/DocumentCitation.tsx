import { useEffect, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { closeDocumentPanel, useDocumentPortal } from "@/lib/document-preview-panel"
import type { AttachmentCitation } from "../../../../shared/attachment-qa"

function Passage({ thread, href }: { thread: string; href: string }) {
  const [source, setSource] = useState<AttachmentCitation | null>()
  useEffect(() => {
    let live = true
    const read = window.api.file.attachmentQa?.citation
    void (read?.(thread, href) ?? Promise.resolve(null)).then(value => {
      if (live) setSource(value)
    }, () => { if (live) setSource(null) })
    return () => { live = false }
  }, [thread, href])
  return <section data-attachment-citation className="min-h-0 flex-1 overflow-auto text-sm"
    aria-label="原文定位" onKeyDown={e => {
      if (e.key === "Escape" && !e.nativeEvent.isComposing) {
        e.stopPropagation()
        closeDocumentPanel()
      }
    }}>
    {source ? <>
      <h2 className="break-all border-b px-5 py-3 font-medium">{source.name}</h2>
      <div className="p-5">
        <p className="mb-3 break-words text-xs text-muted-foreground">{source.location} · 片段 {source.number}</p>
        <blockquote className="whitespace-pre-wrap break-words border-l-2 border-primary bg-muted/50 p-3 leading-relaxed">
          {source.text}
        </blockquote>
      </div>
    </> : <p role="status" className="p-5 text-muted-foreground">
      {source === null ? "这条原文引用已不可用。请重新添加文档后再提问。" : "正在定位原文…"}
    </p>}
  </section>
}

export function DocumentCitation({ thread, href, children }: {
  thread: string; href: string; children: ReactNode
}) {
  const { selected, target, show } = useDocumentPortal()
  return <>
    <button type="button" data-document-citation className="mx-0.5 inline rounded bg-muted px-1 text-xs text-primary hover:underline"
      aria-pressed={selected} title="定位到附件原文" onClick={event => {
        event.stopPropagation()
        const trigger = event.currentTarget
        show(() => { if (trigger.isConnected) trigger.focus({ preventScroll: true }) })
      }}>{children}</button>
    {selected && target && createPortal(<Passage key={thread + href} thread={thread} href={href} />, target)}
  </>
}
