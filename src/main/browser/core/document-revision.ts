import type { WebContents } from "electron"

// In an isolated world the site cannot supply a revision or remove our observer.
// Refuse a cache hit when content may change without an observed DOM mutation.
const revisionScript = `(() => {
  const key = Symbol.for("devclaw.readOnlySnapshot")
  let state = globalThis[key]
  if (document.readyState !== "complete" || document.designMode === "on" || document.getAnimations().length)
    return null
  const excluded = "iframe,frame,canvas,video,audio,object,embed,input,textarea,select,[contenteditable],[role=textbox],link[rel=stylesheet]"
  if (!state) {
    if (document.querySelector(excluded)) return null
    state = globalThis[key] = { id: performance.now(), revision: 0, checked: -1 }
    const dirty = () => { state.revision++ }
    const observer = new MutationObserver(dirty)
    observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
    const events = ["input","change","focus","blur","load","resize","pointerover","pointerout","scroll"]
    for (const event of events)
      window.addEventListener(event, dirty, {capture: true, passive: true})
    state.dispose = () => {
      observer.disconnect()
      for (const event of events) window.removeEventListener(event, dirty, true)
      delete globalThis[key]
    }
  }
  // Keep mutation observation bounded to a burst of reads.
  clearTimeout(state.timer)
  state.timer = setTimeout(state.dispose, 2000)
  if (state.checked !== state.revision) {
    state.checked = state.revision
    state.safe = !document.querySelector(excluded)
    if (state.safe) {
      for (const element of document.querySelectorAll("*")) {
        if (element.shadowRoot || element.localName.includes("-")) { state.safe = false; break }
      }
    }
  }
  return state.safe ? performance.timeOrigin + ":" + state.id + ":" + state.revision + ":" + innerWidth + ":" + innerHeight : null
})()`

export async function documentRevision(contents: WebContents): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const revision = await Promise.race([
      contents.executeJavaScriptInIsolatedWorld(1001, [{ code: revisionScript }]),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 250) })
    ])
    return typeof revision === "string" ? revision : null
  } finally {
    clearTimeout(timer)
  }
}
