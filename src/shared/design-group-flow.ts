import { parse } from "parse5"
import { resolveDesignGroupRoute, type DesignPageRole } from "./design-group-route"

export interface DesignGroupFlowNode {
  sessionId: string
  title: string
  routePath: string
  pageRole: DesignPageRole
  brokenLinks: string[]
}

export interface DesignGroupFlowEdge {
  fromSessionId: string
  toSessionId: string
  fromRoutePath: string
  toRoutePath: string
  label: string
  search: string
  hash: string
}

export interface DesignGroupFlowMap {
  groupId: string
  revision: string
  nodes: DesignGroupFlowNode[]
  edges: DesignGroupFlowEdge[]
}

export interface DesignGroupHtmlLink {
  rawHref: string
  routePath: string
  search: string
  hash: string
  label: string
}

export interface DesignGroupHtmlLinkExtraction {
  links: DesignGroupHtmlLink[]
  brokenLinks: string[]
}

type Node = {
  nodeName: string
  value?: string
  childNodes?: Node[]
  attrs?: Array<{ name: string; value: string }>
}

function textContent(node: Node): string {
  if (node.nodeName === "#text") return node.value ?? ""
  return (node.childNodes ?? []).map(textContent).join(" ").replace(/\s+/g, " ").trim()
}

function attr(node: Node, name: string): string | undefined {
  return node.attrs?.find((item) => item.name.toLowerCase() === name)?.value
}

function ignoredHref(raw: string, download = false): boolean {
  return download || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(raw) && !/^design-asset:/i.test(raw) || /^(?:mailto:|tel:|javascript:|blob:|data:)/i.test(raw)
}

function addTarget(
  rawHref: string,
  label: string,
  currentRoutePath: string,
  links: DesignGroupHtmlLink[],
  broken: string[]
) {
  const raw = rawHref.trim()
  if (!raw || ignoredHref(raw)) return
  try {
    const url = new URL(raw, `https://design-group.invalid/${currentRoutePath}`)
    if (url.origin !== "https://design-group.invalid") return
    const routePath = resolveDesignGroupRoute(currentRoutePath, raw)
    links.push({ rawHref: raw, routePath, search: url.search, hash: url.hash, label: label.trim() || raw })
  } catch {
    if (/\.html?(?:[?#]|$)/i.test(raw)) broken.push(raw)
  }
}

/** Extracts static HTML links without executing page JavaScript. */
export function extractDesignGroupHtmlLinks(
  html: string,
  currentRoutePath: string,
  knownRoutes?: ReadonlySet<string> | readonly string[]
): DesignGroupHtmlLinkExtraction {
  const links: DesignGroupHtmlLink[] = []
  const brokenLinks: string[] = []
  const document = parse(html) as unknown as Node
  const visit = (node: Node) => {
    if (node.nodeName.toLowerCase() === "a") {
      const href = attr(node, "href")
      if (href && !attr(node, "download")) addTarget(href, textContent(node), currentRoutePath, links, brokenLinks)
    }
    for (const child of node.childNodes ?? []) visit(child)
  }
  visit(document)
  const expression = /\b(?:window\.)?__designNavigate\s*\(\s*(['"])([^'"\r\n]+)\1\s*\)|\b(?:location\.(?:assign|replace)|history\.(?:pushState|replaceState))\s*\(\s*[^,)]*?(?:,\s*[^,)]*)*?\s*(?:,\s*)?(['"])([^'"\r\n]+)\3\s*\)/g
  for (const match of html.matchAll(expression)) {
    const raw = match[2] ?? match[4]
    if (raw) addTarget(raw, "脚本导航", currentRoutePath, links, brokenLinks)
  }
  if (knownRoutes) {
    const known = knownRoutes instanceof Set ? knownRoutes : new Set(knownRoutes)
    for (const link of links) {
      if (/\.html?(?:[?#]|$)/i.test(link.rawHref) && !known.has(link.routePath)) brokenLinks.push(link.rawHref)
    }
  }
  return {
    links,
    brokenLinks: [...new Set(brokenLinks)]
  }
}
