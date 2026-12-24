/** URL and editing checks serve Bot page release and Browser Panel parking.
 * Keep restoration rules conservative for both independent page owners. */
import type { WebContents } from "electron"

const signInPath = /(?:^|\/)(?:login|log-in|signin|sign-in|oauth2?|sso|2fa|captcha)(?:[/?#]|$)/i
const sensitiveKey = /^(?:access_token|id_token|refresh_token|token|code|ticket|signature|x-amz-signature)$/i

export function restorableBrowserUrl(address: string): boolean {
  if (address.length > 4096 || !URL.canParse(address)) return false
  const url = new URL(address)
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false
  // Single-page apps may route login or receive credentials in the fragment.
  const fragment = url.hash.slice(1)
  if (signInPath.test(url.pathname) || signInPath.test(fragment)) return false
  for (const name of url.searchParams.keys()) if (sensitiveKey.test(name)) return false
  for (const name of new URLSearchParams(fragment.replace(/[?#]/g, "&")).keys())
    if (sensitiveKey.test(name)) return false
  return true
}

export const editingSurface = [
  'input:not([type="hidden"],[type="button"],[type="reset"],[type="submit"],[type="image"])',
  "textarea", "select", '[contenteditable]:not([contenteditable="false"])', '[role="textbox"]', "canvas",
  "video", "audio", "object", "embed"
].join(",")

// Only the local workbench can use this path. Never serialize Chromium pageState
// (which can contain form data), cookies, or a document supplied by the site.
export async function canParkWorkbenchPage(contents: WebContents): Promise<boolean> {
  const inspect = (selector: string) => {
    if (document.readyState !== "complete" || document.designMode === "on" || document.querySelector(selector))
      return false
    if (location.href === "about:blank" && document.body?.hasChildNodes()) return false
    // No proof of read-only state for embedded documents or custom editors.
    for (const element of document.querySelectorAll("*")) {
      if (element.shadowRoot || element.localName.includes("-")) return false
    }
    return true
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      contents.executeJavaScriptInIsolatedWorld(1001, [{
        code: "(" + inspect.toString() + ")(" + JSON.stringify(editingSurface + ",iframe,frame") + ")"
      }]).then(value => value === true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 1500) })
    ])
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}
