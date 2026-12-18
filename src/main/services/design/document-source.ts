import { createHash } from "node:crypto"
import fs from "node:fs"
import { designAttr, type DesignSourceNode } from "../../../shared/design-node-ids"

export const sourceHash = (text: string): string =>
  `sha256:${createHash("sha256").update(text).digest("hex")}`

export function nodeText(node: DesignSourceNode): string {
  const text = (n: typeof node.element | (typeof node.element.childNodes)[number]): string =>
    "tagName" in n && ["script", "style", "template", "noscript"].includes(n.tagName)
      ? ""
      : "value" in n
        ? n.value
        : "childNodes" in n
          ? n.childNodes.map((c) => text(c)).join(" ")
          : ""
  return text(node.element).replace(/\s+/g, " ").trim()
}
export function verifyDesignPatchDependencies(files: Record<string, string>): void {
  for (const [file, hash] of Object.entries(files)) {
    if (!fs.existsSync(file) || sourceHash(fs.readFileSync(file, "utf8")) !== hash)
      throw new Error("引用的样式文件已变化，请重新提交修改")
  }
}
export function nodeTokens(node: DesignSourceNode): string[] {
  return [
    node.element.tagName,
    ...node.element.attrs.map((a) => `[${a.name}]`),
    ...(designAttr(node.element, "class") || "")
      .split(/\s+/)
      .filter(Boolean)
      .map((c) => `.${c}`),
    ...(designAttr(node.element, "id") ? [`#${designAttr(node.element, "id")}`] : [])
  ]
}
