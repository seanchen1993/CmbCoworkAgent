export const DESIGN_TITLE_LIMIT = 160

function cleanTitle(value: string) {
  return value
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "")
    .normalize("NFC")
    .trim()
}

export function defaultDesignTitle(text: string, fallback = "导入设计") {
  return Array.from(cleanTitle(text)).slice(0, DESIGN_TITLE_LIMIT).join("").trimEnd() || fallback
}

export function defaultImportTitle(fileName: string, fallback = "导入设计") {
  const base = cleanTitle(fileName.split(/[\\/]/).at(-1) ?? "")
  return defaultDesignTitle(base.replace(/\.(?:zip|json|fig|html?)$/i, ""), fallback)
}

export function validateDesignTitle(title: unknown): string {
  const value =
    typeof title === "string" && title.length <= DESIGN_TITLE_LIMIT * 8 ? cleanTitle(title) : ""
  if (!value || Array.from(value).length > DESIGN_TITLE_LIMIT)
    throw new Error(`设计稿名称须为 1–${DESIGN_TITLE_LIMIT} 个字符`)
  return value
}
