import { CodegenError } from "./design-codegen"

const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i

export function hasCodegenControlChars(text: string): boolean {
  return Array.from(text).some(
    (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127
  )
}

export function normalizeCodegenPath(value: string): string {
  const parts = value.replace(/\\/g, "/").normalize("NFC").split("/")
  if (
    value.length > 1024 ||
    parts.some(
      (part) =>
        !part ||
        part.length > 255 ||
        part === "." ||
        part === ".." ||
        /[<>:"|?*]/u.test(part) ||
        hasCodegenControlChars(part) ||
        /[. ]$/u.test(part) ||
        device.test(part) ||
        /^\.(?:git|cmb-design)$|^\.cmb-codegen(?:$|-)/i.test(part)
    )
  )
    throw new CodegenError("INVALID_INPUT", "Invalid project-relative path")
  return parts.join("/")
}

export function codegenPathKey(path: string): string {
  return normalizeCodegenPath(path).toLowerCase()
}

export function validateCodegenPaths(paths: readonly string[]): string[] {
  const normalized = paths.map(normalizeCodegenPath)
  const files = new Set<string>()
  const directories = new Map<string, string>()
  for (const path of normalized) {
    const key = codegenPathKey(path)
    if (files.has(key) || directories.has(key)) {
      throw new CodegenError("INVALID_INPUT", "Conflicting output paths")
    }
    files.add(key)
    const segments = path.split("/")
    for (let depth = 1; depth < segments.length; depth++) {
      const parent = segments.slice(0, depth).join("/")
      const parentKey = codegenPathKey(parent)
      if (
        files.has(parentKey) ||
        (directories.has(parentKey) && directories.get(parentKey) !== parent)
      ) {
        throw new CodegenError("INVALID_INPUT", "Conflicting output directories")
      }
      directories.set(parentKey, parent)
    }
  }
  return normalized
}
