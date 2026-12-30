import type { Page } from "playwright"
import { editingSurface } from "../browser/core/page-retention"
export { restorableBrowserUrl } from "../browser/core/page-retention"

/** A task keeps only a locator for a read-only result, never renderer or account state. */
export interface WorkBrowserTab {
  id: string
  url: string
  title: string
  order: number
}

export interface WorkBrowserTabStorage {
  get(scope: string): WorkBrowserTab[] | undefined
  set(scope: string, tabs: WorkBrowserTab[]): void
}

// Playwright returns from runBeforeUnload before Chromium finishes closing the tab.
// Keep the task lock until a competing reopen can see either a closed page or its dialog.
export async function closeReadOnlyBrowserPage(page: Page): Promise<void> {
  let settled!: () => void
  const outcome = new Promise<void>(resolve => { settled = resolve })
  page.once("close", settled)
  page.once("dialog", settled)
  const timeout = setTimeout(settled, 1500)
  timeout.unref?.()
  try {
    await page.close({ runBeforeUnload: true })
    await outcome
  } finally {
    clearTimeout(timeout)
    page.off("close", settled)
    page.off("dialog", settled)
  }
}

/** Checked only at delivery, never during navigation or preview. Playwright's CSS locator also
 * covers open shadow roots. Keep forms, editors, upload fields and canvases even if untouched:
 * the site may already have restored a draft which the Bot did not type. */
export async function isReadOnlyBrowserPage(page: Page): Promise<boolean> {
  const frames = page.frames()
  if (!frames.length || frames.length > 16) return false
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const verified = Promise.all(frames.map(frame => frame.locator(editingSurface).evaluateAll(elements =>
      document.designMode !== "on" && elements.every(element =>
        element instanceof HTMLInputElement && element.type === "search" && element.value === ""))))
      .then(results => results.every(Boolean))
    return await Promise.race([verified, new Promise<false>(resolve => {
      timer = setTimeout(() => resolve(false), 1500)
      timer.unref?.()
    })])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
