import { runInNewContext } from "node:vm"
import { expect, it } from "vitest"
import type { CanvasDomSnapshot } from "../../../../shared/design-canvas-dom-snapshot"
import { normalizeDomSnapshot } from "./dom-normalize"
import { extractCanvasDom } from "./dom-snapshot"

it("extracts ordered, bounded text fragments when evaluated without module bindings", async () => {
  const rect = { x: 24, y: 40, width: 120, height: 20 }
  const document = {
    title: "Fixture", images: [], fonts: { ready: Promise.resolve() }, documentElement: { scrollHeight: 200 },
    defaultView: {
      getComputedStyle: (element: { localName: string }, pseudo?: string) => pseudo ? { content: "none" } : {
        display: /^(button|strong|br)$/.test(element.localName) ? "inline" : "block",
        visibility: "visible", whiteSpace: "normal", fontWeight: element.localName === "strong" ? "700" : "400"
      }
    },
    createRange: () => ({
      selectNode: () => undefined, selectNodeContents: () => undefined,
      getBoundingClientRect: () => rect, getClientRects: () => [rect, rect, rect]
    })
  }
  const text = (textContent: string) => ({ nodeType: 3, ownerDocument: document, textContent })
  const element = (localName: string, childNodes: unknown[], attrs: Record<string, string> = {}) => ({
    nodeType: 1, localName, ownerDocument: document, childNodes,
    getBoundingClientRect: () => rect, getAttribute: (name: string) => attrs[name] ?? null,
    hasAttribute: (name: string) => name in attrs, classList: { contains: () => false }, matches: () => false
  })
  const body = { ...element("body", [element("button", [text("打开 "), element("strong", [text("🌍")]),
    element("br", []), text("详情")], { "aria-label": "查看详情" })]), scrollHeight: 200 }
  const snapshot: CanvasDomSnapshot = await runInNewContext(
    `(${extractCanvasDom.toString()})(8000, 64, { text: 600000, textPerNode: 16384, fragments: 2, fragmentsPerNode: 1 })`,
    { document: { ...document, body }, innerWidth: 300, innerHeight: 100, setTimeout: () => undefined }
  )
  expect(snapshot).toMatchObject({ schemaVersion: 1, viewport: { width: 300, height: 100 }, bounds: { height: 200 } })
  const button = snapshot.children[0].children?.[0]
  expect(button).toMatchObject({ semanticHints: { button: true, ariaLabel: "查看详情" }, tag: "button" })
  expect(button?.children).toMatchObject([
    { text: "打开 ", sourceOrder: 2, fragments: [rect] },
    { tag: "strong", children: [{ text: "🌍", sourceOrder: 4, fragments: [rect] }] },
    { text: "\n", lineBreak: true, sourceOrder: 5 }, { text: "详情", sourceOrder: 6 }
  ])
  expect(button?.children?.[2].fragments).toBeUndefined()
  expect(normalizeDomSnapshot(snapshot).children).toMatchObject([{
    name: "按钮 · 查看详情", children: [{ text: "打开 🌍\n详情", styleRuns: [{ start: 3, length: 2, style: { fontWeight: "700" } }] }]
  }])
})

it("measures visible control content and list markers without reading sensitive input values", async () => {
  const rect = { x: 30, y: 75, width: 110, height: 28 }
  const document = {
    title: "Controls", images: [], fonts: { ready: Promise.resolve() }, documentElement: { scrollHeight: 200 },
    defaultView: { getComputedStyle: (element: { localName: string }, pseudo?: string) => {
      if (pseudo === "::marker") return { content: "normal", fontSize: "14px", color: "rgb(0, 0, 0)" }
      if (pseudo === "::placeholder") return { color: "rgb(110, 110, 110)" }
      if (pseudo) return { content: "none" }
      return { display: element.localName === "li" ? "list-item" : "block", visibility: "visible", appearance: "auto",
        listStyleType: "disc", listStylePosition: "outside", fontSize: "14px", paddingLeft: "5px", borderLeftWidth: "1px" }
    } }
  }
  const element = (localName: string, childNodes: unknown[] = []) => ({
    nodeType: 1, ownerDocument: document, namespaceURI: "http://www.w3.org/1999/xhtml", localName, childNodes,
    getBoundingClientRect: () => rect, getAttribute: () => null, hasAttribute: () => false,
    classList: { contains: () => false }, matches: () => false
  })
  const sensitive = ["password", "file", "hidden"].map(type => Object.defineProperty({ ...element("input"), type }, "value", {
    get: () => { throw new Error("Sensitive data was read") }
  }))
  const body = { ...element("body", [
    { ...element("input"), type: "text", value: "接收人", placeholder: "请输入" },
    { ...element("textarea"), value: "第一行\n第二行" },
    { ...element("select"), selectedOptions: [{ label: "已付款" }], size: 0 },
    ...sensitive, element("li")
  ]), scrollHeight: 200 }
  const snapshot: CanvasDomSnapshot = await runInNewContext(`(${extractCanvasDom.toString()})(8000, 64)`,
    { document: { ...document, body }, innerWidth: 300, innerHeight: 100, setTimeout: () => undefined })
  expect(snapshot.sensitiveRects).toEqual([rect, rect, rect])
  expect(snapshot.children[0].children).toMatchObject([
    { control: { value: "接收人", placeholder: "请输入", contentBounds: { x: 36 } } },
    { control: { value: "第一行\n第二行" } }, { control: { value: "已付款", indicatorBounds: expect.any(Object) } },
    { control: { type: "password", sensitive: true } }, { control: { type: "file", sensitive: true } },
    { children: [{ pseudo: "marker", text: "•" }] }
  ])
  for (const secret of snapshot.children[0].children?.slice(3, 5) ?? []) expect(secret.control?.value).toBeUndefined()
})

it("collects safe CSS scalars and retains each same-valued property's selector origin", async () => {
  const rect = { x: 0, y: 0, width: 100, height: 40 }
  const raw: Record<string, string> = { "--color-card": "#ff0066", "--color-accent": "#ff0066", "--spacing-base": "0.5rem",
    "--color-remote": "url(https://example.com/asset)", "--color-secret": "#ffffff", "--control": "arbitrary" }
  const declarations = (values: Record<string, string>) => ({ getPropertyValue: (name: string) => values[name] ?? "" })
  const root = { scrollHeight: 200, localName: "html", matches: () => false }
  const doc = { title: "Fixture", images: [], fonts: { ready: Promise.resolve() }, documentElement: root,
    URL: "design-canvas-capture://package/index.html", styleSheets: [{ disabled: false, media: { mediaText: "" }, cssRules: [
      { selectorText: ".card", style: declarations({ "background-color": "var(--color-card)", padding: "var(--spacing-base)" }) },
      { selectorText: ".accent", style: declarations({ "background-color": "var(--color-accent)" }) }
    ] }, { href: "https://example.com/style.css", disabled: false, media: { mediaText: "" },
      get cssRules() { throw new Error("Cross-origin rule list was accessed") } }],
    defaultView: { getComputedStyle: (item: { localName: string }) => item === root ? {
      fontSize: "16px", length: Object.keys(raw).length, item: (index: number) => Object.keys(raw)[index], ...declarations(raw)
    } : { display: "block", visibility: "visible", backgroundColor: "rgb(255, 0, 102)" } }
  }
  const element = (localName: string, selector: string, childNodes: unknown[] = []) => ({ localName, nodeType: 1, ownerDocument: doc,
    childNodes, getBoundingClientRect: () => rect, getAttribute: () => null, hasAttribute: () => false,
    classList: { contains: () => false }, matches: (value: string) => value === selector })
  const body = { ...element("body", ".body", [element("div", ".card"), element("div", ".accent")]), scrollHeight: 200 }
  const globals = { ...doc, body }
  for (const element of [body, ...body.childNodes as ReturnType<typeof element>[]]) element.ownerDocument = globals
  const snapshot: CanvasDomSnapshot = await runInNewContext(`(${extractCanvasDom.toString()})(8000, 64)`,
    { document: globals, innerWidth: 300, innerHeight: 100, setTimeout: () => undefined, URL, CSS: { supports: () => true } })
  expect(snapshot.customProperties).toEqual([{ name: "--color-card", value: "#ff0066" }, { name: "--color-accent", value: "#ff0066" },
    { name: "--spacing-base", value: "8px" }])
  expect(snapshot.children[0].children).toMatchObject([
    { tokenRefs: { backgroundColor: "--color-card", paddingTop: "--spacing-base" } },
    { tokenRefs: { backgroundColor: "--color-accent" } }
  ])
})
