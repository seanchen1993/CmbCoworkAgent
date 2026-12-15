/** Runs against the mounted preview, including inside the asset preview bridge. */
export function snapshotDesignConversionPreview(doc: Document, maxBytes: number) {
  const view = doc.defaultView
  if (!doc.body || !view || doc.readyState === "loading") return null
  const clone = doc.documentElement.cloneNode(true) as HTMLElement
  let hasLiveControlState = false
  const controls = "input,textarea,option"
  const copies = [...clone.querySelectorAll(controls)]
  for (const [index, element] of [...doc.querySelectorAll(controls)].entries()) {
    const copy = copies[index]
    switch (element.localName) {
      case "input": {
        const input = element as HTMLInputElement
        if (/^(password|file|hidden)$/.test(input.type)) copy.removeAttribute("value")
        else {
          hasLiveControlState ||= input.value !== input.defaultValue || input.checked !== input.defaultChecked
          copy.setAttribute("value", input.value)
          copy.toggleAttribute("checked", input.checked)
        }
        break
      }
      case "textarea": {
        const textarea = element as HTMLTextAreaElement
        hasLiveControlState ||= textarea.value !== textarea.defaultValue
        copy.textContent = textarea.value
        break
      }
      case "option": {
        const option = element as HTMLOptionElement
        hasLiveControlState ||= option.selected !== option.defaultSelected
        copy.toggleAttribute("selected", option.selected)
        break
      }
    }
  }
  const hostSelector = "[data-design-host-runtime],[data-design-editor-mode],[data-design-host-overlay]"
  const runtimeAttributes = new Set([
    "data-design-preview-node",
    "data-design-preview-instance",
    "data-design-preview-draft",
    "data-design-preview-run",
    "data-design-preview-revision",
    "data-design-artifact-revision"
  ])
  const source = new URL(doc.URL)
  const localAsset = (value: string) => value.replace(/design-asset:\/\/[^\s"'<>,)]+/g, (match) => {
    try {
      const url = new URL(match)
      if (url.protocol === source.protocol && url.host === source.host)
        return url.pathname + url.search + url.hash
    } catch {
      // Malformed URLs are handled when the sanitized document is replayed.
    }
    return match
  })
  const originalStyles = [...doc.querySelectorAll("style")]
  const clonedStyles = [...clone.querySelectorAll("style")]
  originalStyles.forEach((style, index) => {
    if (style.closest(hostSelector) || !style.sheet) return
    try {
      clonedStyles[index].textContent = localAsset([...style.sheet.cssRules].map(rule => rule.cssText).join("\n"))
    } catch {
      // Preserve the original style text when CSSOM access is unavailable.
    }
  })
  for (const element of clone.querySelectorAll(hostSelector + ",script,base")) element.remove()
  for (const element of [clone, ...clone.querySelectorAll("*")]) {
    if (element.classList.contains("__cm_h")) element.classList.remove("__cm_h")
    const previewNodeId = element.getAttribute("data-design-preview-node")
    if (previewNodeId && element.getAttribute("data-design-node") === previewNodeId)
      element.removeAttribute("data-design-node")
    for (const attr of [...element.attributes]) {
      if (runtimeAttributes.has(attr.name) || (attr.name.startsWith("on") && attr.name in element))
        element.removeAttribute(attr.name)
    }
    // Asset previews may resolve same-package URLs while the app is rendering.
    for (const name of ["src", "srcset", "href", "poster", "xlink:href", "style"]) {
      const raw = element.getAttribute(name)
      if (raw?.includes("design-asset://")) element.setAttribute(name, localAsset(raw))
    }
  }
  const html = "<!DOCTYPE html>\n" + clone.outerHTML
  if (new TextEncoder().encode(html).length > maxBytes) return null
  return { html, width: view.innerWidth, height: view.innerHeight, hasLiveControlState }
}
