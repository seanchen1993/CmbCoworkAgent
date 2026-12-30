import type { Ref } from "react"
import { Check, ChevronDown, Globe, Layers2, Loader2 } from "lucide-react"
import { ItemIndicator, RadioGroup, RadioItem } from "@radix-ui/react-dropdown-menu"
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuTrigger
} from "@/components/ui/dropdown-menu"
import type { BotBrowserState } from "../../../../shared/bots/contracts"

type BrowserPage = BotBrowserState["pages"][number]

export function browserPageTitle(page: BrowserPage) {
  if (page.url === "about:blank" && (!page.title || page.title === "about:blank")) return "空白页"
  return page.title || page.url || "无标题网页"
}

export function BotBrowserPages({ pages, selected, disabled, overview, loading, onSelect, triggerRef }: {
  pages: BrowserPage[]
  selected?: string
  disabled: boolean
  overview?: boolean
  loading?: boolean
  onSelect(id: string): void
  triggerRef?: Ref<HTMLButtonElement>
}) {
  if (!pages.length) return null
  if (pages.length === 1) {
    if (!overview) return null
    const title = browserPageTitle(pages[0])
    return (
      <button ref={triggerRef} type="button" className="bot-browser-pages-trigger" disabled={disabled}
        aria-label={`打开网页：${title}`} title={title} onClick={() => onSelect(pages[0].id)}>
        {loading ? <Loader2 size={15} className="animate-spin" /> : <Globe size={15} />}
        <span>{title}</span>
      </button>
    )
  }
  const label = overview ? "查看网页" : "切换网页"
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button ref={triggerRef} type="button" className="bot-browser-pages-trigger" disabled={disabled}
          title={label} aria-label={`${label}，共 ${pages.length} 个`}>
          {loading ? <Loader2 size={15} className="animate-spin" /> : <Layers2 size={15} />}
          {pages.length} 个网页 <ChevronDown size={12} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={overview ? "start" : "end"} collisionPadding={10} data-bot-popup
        aria-label="任务网页" aria-labelledby={undefined} className="bot-workspace-menu bot-browser-pages-menu rounded-xl">
        <RadioGroup value={overview ? undefined : selected} onValueChange={id => {
          if (overview || id !== selected) onSelect(id)
        }}>
          {pages.map(page => (
            <RadioItem key={page.id} value={page.id} textValue={browserPageTitle(page)} title={page.url}
              className="bot-browser-page-option">
              <span>{browserPageTitle(page)}</span>
              <ItemIndicator><Check size={15} aria-hidden="true" /></ItemIndicator>
            </RadioItem>
          ))}
        </RadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
