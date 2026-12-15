import { useRef, useState } from "react"
import * as DropdownMenu from "@radix-ui/react-dropdown-menu"
import { ChevronDown } from "lucide-react"
import { toast } from "sonner"
import {
  canOpenTurnFileInDefaultApp,
  type TurnFileAction
} from "../../../../shared/turn-file-changes"
import { Button } from "./button"
import { cn } from "@/lib/utils"
import { OpenInIdeRequest } from "./open-in-ide-button"

type Editor = Extract<TurnFileAction, { action: "open-in-ide" }>["editor"]
const menuItem = "cursor-default select-none rounded px-2 py-1.5 text-xs outline-none data-[highlighted]:bg-background-interactive data-[disabled]:opacity-50"
const menuDivider = "my-1 border-t border-border/70"

export interface FileOpenMenuAction {
  label: string
  onSelect: () => void
  disabled?: boolean
}

export function TurnFileOpenButton({ threadId, path, currentPath, onOpen, actions }: {
  threadId: string
  path: string
  currentPath?: string
  onOpen?: (trigger: HTMLButtonElement) => void
  actions?: readonly FileOpenMenuAction[]
}) {
  const pending = useRef(false)
  const menuTrigger = useRef<HTMLButtonElement>(null)
  const [ideTrigger, setIdeTrigger] = useState<HTMLButtonElement | null>(null)
  const defaultApp = currentPath ? canOpenTurnFileInDefaultApp(currentPath) : false
  const openLabel = onOpen ? "打开当前文件" : defaultApp ? "用系统默认应用打开" : "在本地 IDE 打开"

  async function act(action: TurnFileAction["action"], editor?: Editor): Promise<string | undefined> {
    if (pending.current || !currentPath) return undefined
    pending.current = true
    try {
      const file = { path, currentPath }
      if (action !== "open-in-ide") await window.api.turnFiles.fileAction(threadId, { ...file, action })
      else if (editor) {
        const result = await window.api.turnFiles.fileAction(threadId, { ...file, action, editor })
        if (typeof result !== "boolean") return result.message
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      toast.error(message.replace(/^Error invoking remote method 'turnFiles:fileAction':\s*(?:Error:\s*)?/, ""))
    } finally {
      pending.current = false
    }
    return undefined
  }

  function openInIde(trigger: HTMLButtonElement | null) {
    if (currentPath && !pending.current && !ideTrigger && trigger) setIdeTrigger(trigger)
  }

  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      toast.success("文件路径已复制")
    } catch {
      toast.error("复制文件路径失败")
    }
  }

  return (
    <DropdownMenu.Root modal={false}>
      <div className={cn("inline-flex shrink-0 rounded-md border border-border", onOpen ? "h-6" : "h-7")}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={cn("h-full rounded-r-none", onOpen ? "px-1.5 text-xs" : "px-2 text-sm")}
          aria-label={`${openLabel} ${path}`}
          title={openLabel}
          disabled={!currentPath}
          onClick={(event) => {
            if (onOpen) onOpen(event.currentTarget)
            else if (defaultApp) void act("open-default")
            else openInIde(event.currentTarget)
          }}
        >
          打开
        </Button>
        <DropdownMenu.Trigger asChild>
          <Button
            ref={menuTrigger}
            type="button"
            variant="ghost"
            className="h-full w-5 rounded-l-none border-l border-border p-0"
            aria-label={`文件操作 ${path}`}
            title="文件操作"
          >
            <ChevronDown aria-hidden className="size-3" />
          </Button>
        </DropdownMenu.Trigger>
      </div>
      <DropdownMenu.Portal>
        <DropdownMenu.Content
          align="end"
          sideOffset={4}
          className="z-[100] max-h-[var(--radix-dropdown-menu-content-available-height)] max-w-[calc(100vw-1rem)] min-w-36 overflow-y-auto rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-lg"
        >
          <DropdownMenu.Item className={menuItem} disabled={!defaultApp} onSelect={() => void act("open-default")}>
            用系统默认应用打开
          </DropdownMenu.Item>
          <DropdownMenu.Item className={menuItem} disabled={!currentPath}
            onSelect={() => openInIde(menuTrigger.current)}>
            在本地 IDE 打开
          </DropdownMenu.Item>
          <DropdownMenu.Separator className={menuDivider} />
          <DropdownMenu.Item className={menuItem} disabled={!currentPath} onSelect={() => void act("reveal")}>
            在文件管理器中显示
          </DropdownMenu.Item>
          <DropdownMenu.Item className={menuItem} disabled={!currentPath} onSelect={() => void act("save-as")}>
            另存为…
          </DropdownMenu.Item>
          <DropdownMenu.Item className={menuItem} disabled={!currentPath}
            onSelect={() => { if (currentPath) void copy(currentPath) }}>
            复制绝对路径
          </DropdownMenu.Item>
          <DropdownMenu.Item className={menuItem} onSelect={() => void copy(path)}>
            复制相对路径
          </DropdownMenu.Item>
          {!!actions?.length && <>
            <DropdownMenu.Separator className={menuDivider} />
            {actions.map(({ label, onSelect, disabled }) => (
              <DropdownMenu.Item key={label} className={menuItem} disabled={disabled} onSelect={onSelect}>
                {label}
              </DropdownMenu.Item>
            ))}
          </>}
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
      {ideTrigger && currentPath && (
        <OpenInIdeRequest
          filePath={currentPath}
          launch={(editor) => act("open-in-ide", editor)}
          onDismiss={() => setIdeTrigger(null)}
          onCloseAutoFocus={(event) => {
            if (!ideTrigger.isConnected) return
            event.preventDefault()
            ideTrigger.focus({ preventScroll: true })
          }}
        />
      )}
    </DropdownMenu.Root>
  )
}
