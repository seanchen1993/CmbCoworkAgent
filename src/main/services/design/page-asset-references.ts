import { parse, type DefaultTreeAdapterMap } from "parse5"
import * as css from "css-tree/dist/csstree.esm"
import type { DesignPageAssetRef } from "../../../shared/design-assets"
import { isManagedPageAssetPath } from "./page-assets"
import { splitSrcsetUrls } from "./package-dependencies"
import type { DesignImageCheck } from "./artifact-validator"

function imageReferences(html: string, checkScripts: boolean) {
  const refs: Array<{ value: string; decodeOnly?: boolean }> = []
  const bases: string[] = []
  const add = (value: string, decodeOnly = false) => refs.push({ value: value.trim(), decodeOnly })
  const stylesheet = (source: string, context: "stylesheet" | "declarationList") => {
    const ast = css.parse(source, { context })
    css.walk(ast, (node) => {
      if (node.type === "Url") add(node.value, true)
      if (node.type === "Function" && /^(?:-webkit-)?image-set$/i.test(node.name)) {
        node.children.forEach((child) => { if (child.type === "String") add(child.value, true) })
      }
    })
  }
  const visit = (node: DefaultTreeAdapterMap["node"]): void => {
    if ("tagName" in node) {
      for (const { name, value } of node.attrs) {
        if (node.tagName === "base" && name === "href") bases.push(value)
        if (name === "style") stylesheet(value, "declarationList")
        if (name === "srcset" || name === "imagesrcset") {
          for (const url of splitSrcsetUrls(value)) add(url, true)
        } else if (name === "src" || name === "poster" || (name === "data" && node.tagName === "object") ||
          (name === "href" && ["image", "link", "use"].includes(node.tagName))) {
          add(value, node.tagName !== "img")
        }
        if (checkScripts && /^(?::|v-bind:)(src|srcset|style)$/.test(name)) scanScript(value)
      }
      const text = node.childNodes.map((child) => "value" in child ? child.value : "").join("")
      if (node.tagName === "style") stylesheet(text, "stylesheet")
      if (node.tagName === "script" && checkScripts) scanScript(text)
      if ("content" in node) visit((node as DefaultTreeAdapterMap["template"]).content)
    }
    if ("childNodes" in node) node.childNodes.forEach(visit)
  }
  const scanScript = (text: string) => {
    for (const match of text.matchAll(/(["'`])((?:\.\/assets\/user\/|data\s*:\s*image\/|design-asset:\/\/|file:\/\/)[^"'`\s]*)\1/gi)) add(match[2], true)
  }
  visit(parse(html))
  return { refs, bases }
}

/** Only new references are authorized here, so edits can preserve pre-existing page assets. */
export function validateDesignPageAssetReferences(
  before: string, after: string, assets: readonly DesignPageAssetRef[] = [], checkScripts = false
): DesignImageCheck[] {
  if (before === after && !assets.length) return []
  const previous = imageReferences(before, checkScripts)
  const candidate = imageReferences(after, checkScripts)
  const allowed = new Set(assets.map(({ relativeSrc }) => relativeSrc))
  const beforeManaged = new Set(previous.refs.map(({ value }) => value).filter(isManagedPageAssetPath))
  const beforeCounts = new Map<string, number>()
  for (const { value } of previous.refs) beforeCounts.set(value, (beforeCounts.get(value) ?? 0) + 1)
  if ((candidate.refs.some(({ value }) => isManagedPageAssetPath(value)) && candidate.bases.length) ||
    JSON.stringify(previous.bases) !== JSON.stringify(candidate.bases)) throw new Error("页面图片不支持 base 地址重定向")
  const used = new Map<string, DesignImageCheck>()
  for (const { value, decodeOnly } of candidate.refs) {
    if (allowed.has(value)) {
      const existing = used.get(value)
      used.set(value, { relativeSrc: value, decodeOnly: existing ? existing.decodeOnly && decodeOnly : decodeOnly })
    }
    if (beforeManaged.has(value)) continue
    const oldCount = beforeCounts.get(value) ?? 0
    if (oldCount) {
      beforeCounts.set(value, oldCount - 1)
      continue
    }
    let normalized = value.replace(/[\u0000-\u0020]/g, "")
    try { normalized = decodeURIComponent(normalized) } catch { /* The original still receives checks. */ }
    if (/^(?:data:image\/|design-asset:|file:|[a-z]:[\\/]|[\\/])/i.test(normalized) ||
      (isManagedPageAssetPath(normalized) && !allowed.has(value)) ||
      (allowed.size && normalized && !/^(?:https?:|#)/i.test(normalized) && !allowed.has(value))) {
      throw new Error("新增图片必须引用本次上传所提供的相对路径，禁止内嵌图片或本机路径")
    }
  }
  if ([...allowed].some((src) => !used.has(src))) throw new Error("候选页面未使用本次提供的页面图片")
  return [...used.values()]
}
