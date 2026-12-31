import type { BrowserContext, Page } from "playwright"

import type { WpsDocumentReadOptions, WpsDocumentText } from "../browser/core/wps-document"

export const BOT_SCREENSHOT_TIMEOUT_MS = 60_000
export const BOT_PAGE_CREATION_TIMEOUT_MS = 30_000

export type BotBrowserToolbarAction = {
  action: "back" | "forward" | "reload" | "new" | "close" | "navigate" | "return"
  url?: string
}

/** Local Electron and future remote engines keep process/platform effects outside Bot coordination. */
export interface BotBrowserEngine {
  context: BrowserContext
  /** All opener-less tabs, including toolbar requests, go through createPage. */
  managesNewTabs?: boolean
  createPage(): Promise<Page>
  /** Confirm destruction only for an already identified, hidden native target. */
  destroyRevokedPage?(page: Page): boolean
  readWpsDocument(page: Page, options: WpsDocumentReadOptions): Promise<WpsDocumentText>
  documentRevision?(page: Page): Promise<string | null>
  /** Browser-owned metadata must remain readable while a page's JavaScript dialog is open. */
  getTitle(page: Page): Promise<string>
  getPageState(page: Page): Promise<{ title: string; canGoBack: boolean; canGoForward: boolean }>
  /** Capture the owned page. Previews remain viewport JPEGs; task attachments are PNGs. */
  capturePage(page: Page, format?: "preview" | "thumbnail" | "png" | "fullPagePng", signal?: AbortSignal): Promise<Buffer>
  show(page: Page, generation?: number, instruction?: string): Promise<void>
  onWindowHidden(listener: (page: Page, generation: number) => void): () => void
  /** Exclude trusted browser chrome from task-owned content pages. */
  isContentPage?(page: Page): Promise<boolean>
  onToolbarAction?(
    listener: (page: Page, generation: number, action: BotBrowserToolbarAction) => Promise<void>
  ): () => void
  hide(): Promise<void>
  close(): Promise<void>
}
