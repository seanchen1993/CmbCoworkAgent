import type { Page } from "playwright"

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

export function restorableBrowserUrl(address: string): boolean {
  if (address.length > 4096 || !URL.canParse(address)) return false
  const url = new URL(address)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false
  // A login challenge or one-time link must remain in its original tab.
  if (/(?:^|\/)(?:login|log-in|signin|sign-in|oauth2?|sso|2fa|captcha)(?:\/|$)/i.test(url.pathname)) return false
  return !/(?:[?#&])(?:access_token|id_token|refresh_token|token|code|ticket|signature|x-amz-signature)=/i.test(url.search + url.hash)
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
const editingSurface = [
  'input:not([type="hidden"],[type="button"],[type="reset"],[type="submit"],[type="image"])',
  "textarea", "select", '[contenteditable]:not([contenteditable="false"])', '[role="textbox"]', "canvas"
].join(",")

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
