import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { localizeCaptureAssets } from "./capture-assets"
import { extractDesignPageSnapshot } from "./page-snapshot"

/** The DOM operations used by the stylesheet and iframe capture fixtures. */
class FixtureElement {
  readonly children: FixtureElement[] = []
  readonly style: Record<string, string> = {}
  parent?: FixtureElement
  textContent = ""
  sheet?: { cssRules: Array<{ cssText: string }>; href: string; media: { mediaText: string } }

  constructor(readonly tagName: string, private attrs: Record<string, string> = {}) {}

  get attributes() {
    return Object.entries(this.attrs).map(([name, value]) => ({ name, value }))
  }

  get outerHTML(): string {
    const name = this.tagName.toLowerCase()
    const attrs = this.attributes.map(({ name, value }) => ` ${name}="${value}"`).join("")
    const opening = `<${name}${attrs}>`
    return ["link", "meta"].includes(name)
      ? opening
      : opening + this.textContent + this.children.map((element) => element.outerHTML).join("") + `</${name}>`
  }

  cloneNode(): FixtureElement {
    const clone = new FixtureElement(this.tagName, { ...this.attrs })
    clone.textContent = this.textContent
    clone.append(...this.children.map((child) => child.cloneNode()))
    return clone
  }

  querySelectorAll(selector: string): FixtureElement[] {
    const tags = selector.toUpperCase().split(",")
    const descendants = this.children.flatMap((child) => [child, ...child.querySelectorAll("*")])
    return tags.includes("*") ? descendants : descendants.filter((node) => tags.includes(node.tagName))
  }

  querySelector(selector: string) { return this.querySelectorAll(selector)[0] }
  closest() { return null }
  getAttribute(name: string) { return this.attrs[name] ?? null }
  hasAttribute(name: string) { return name in this.attrs }
  setAttribute(name: string, value: string) { this.attrs[name] = value }
  removeAttribute(name: string) { delete this.attrs[name] }
  toggleAttribute(name: string, enabled: boolean) {
    if (enabled) this.setAttribute(name, "")
    else this.removeAttribute(name)
  }

  append(...elements: FixtureElement[]) {
    for (const element of elements) element.parent = this
    this.children.push(...elements)
  }

  prepend(element: FixtureElement) {
    element.parent = this
    this.children.unshift(element)
  }

  replaceWith(element: FixtureElement) {
    const parent = this.parent!
    parent.children.splice(parent.children.indexOf(this), 1, element)
    element.parent = parent
  }
}

const url = "https://intranet.test/design"
const missingSheet = "https://intranet.test/missing.css?token=secret"

function fixture(...elements: FixtureElement[]) {
  const html = new FixtureElement("HTML")
  const head = new FixtureElement("HEAD")
  const body = new FixtureElement("BODY")
  body.append(...elements)
  html.append(head, body)
  const slots = new WeakMap<FixtureElement, string>()
  vi.stubGlobal("window", { bridge: { slots } })
  vi.stubGlobal("location", { href: url })
  vi.stubGlobal("document", {
    documentElement: html,
    body: { innerText: "Dashboard" },
    baseURI: url,
    title: "Dashboard",
    querySelectorAll: () => [],
    createElement: (name: string) => new FixtureElement(name.toUpperCase())
  })
  vi.stubGlobal("getComputedStyle", () => ({ width: "200px", height: "80px" }))
  for (const name of [
    "HTMLDialogElement", "HTMLStyleElement", "HTMLInputElement", "HTMLTextAreaElement",
    "HTMLOptionElement", "HTMLImageElement", "HTMLCanvasElement", "HTMLObjectElement",
    "HTMLEmbedElement", "HTMLTemplateElement"
  ]) vi.stubGlobal(name, class {})
  vi.stubGlobal("HTMLLinkElement", { [Symbol.hasInstance]: (node: FixtureElement) => node.tagName === "LINK" })
  vi.stubGlobal("HTMLIFrameElement", { [Symbol.hasInstance]: (node: FixtureElement) => node.tagName === "IFRAME" })
  return slots
}

afterEach(() => vi.unstubAllGlobals())

it.each([true, false])("localizes a failed linked stylesheet from the Canvas snapshot (CSSOM sheet present: %s)", async (hasSheet) => {
  const link = new FixtureElement("LINK", { rel: "stylesheet", href: missingSheet })
  if (hasSheet) link.sheet = { cssRules: [], href: missingSheet, media: { mediaText: "" } }
  fixture(link)
  const snapshot = await extractDesignPageSnapshot({ bridgeKey: "bridge", allowedFrameIds: [], canvas: true })
  const fetch = vi.fn(async () => new Response(null, { status: 404 }))
  const directory = await mkdtemp(join(tmpdir(), "design-page-snapshot-"))
  try {
    const localized = await localizeCaptureAssets({
      html: snapshot.html, pageUrl: url, directory, signal: new AbortController().signal,
      bestEffortStylesheets: true, fetch
    })
    expect(fetch).toHaveBeenCalledExactlyOnceWith(missingSheet, expect.anything())
    expect(localized.html).not.toContain("<link")
    expect(localized.warnings).toEqual([{
      code: "resource_missing",
      message: "资源未能保存：https://intranet.test/missing.css（HTTP 404）"
    }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it("preserves the HTML snapshot's CSSOM inlining for an empty linked sheet", async () => {
  const link = new FixtureElement("LINK", { rel: "stylesheet", href: missingSheet })
  link.sheet = { cssRules: [], href: missingSheet, media: { mediaText: "" } }
  fixture(link)
  const snapshot = await extractDesignPageSnapshot({ bridgeKey: "bridge", allowedFrameIds: [] })
  expect(snapshot.html).not.toContain("<link")
  expect(snapshot.html).toContain("<style data-design-capture-sheet-base=")
})

it("keeps a placeholder and warning when an iframe capture was rejected", async () => {
  const iframe = new FixtureElement("IFRAME", { src: "/broken-frame" })
  fixture(iframe).set(iframe, "f_1")
  const snapshot = await extractDesignPageSnapshot({ bridgeKey: "bridge", allowedFrameIds: [], canvas: true })
  expect(snapshot.html).not.toContain("<iframe")
  expect(snapshot.html).toContain("嵌入内容暂不可读取")
  expect(snapshot.warnings).toContainEqual(expect.objectContaining({ code: "embedded_content" }))
})
