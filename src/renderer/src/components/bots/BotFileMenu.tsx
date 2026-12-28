import type { ReactNode } from "react"
import { Close as PopoverClose } from "@radix-ui/react-popover"
import { Download, MoreHorizontal } from "lucide-react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"

export function BotFileMenu({
  name,
  triggerClassName = "bot-icon-button",
  onSave,
  saveDisabled,
  children
}: {
  name: string
  triggerClassName?: string
  onSave(): void
  saveDisabled?: boolean
  children?: ReactNode
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className={triggerClassName} aria-label={`${name}的操作`} title="更多操作">
          <MoreHorizontal size={16} />
        </button>
      </PopoverTrigger>
      <PopoverContent
        data-bot-popup
        align="end"
        className="bot-workspace-menu w-44 rounded-xl p-1.5"
      >
        <BotFileAction disabled={saveDisabled} onClick={onSave}>
          <Download size={14} />
          保存到本机
        </BotFileAction>
        {children}
      </PopoverContent>
    </Popover>
  )
}

export function BotFileAction({
  children,
  disabled,
  onClick
}: {
  children: ReactNode
  disabled?: boolean
  onClick(): void
}) {
  return (
    <PopoverClose
      className="flex w-full items-center gap-2 rounded-md p-2 text-sm hover:bg-accent disabled:opacity-50"
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </PopoverClose>
  )
}
