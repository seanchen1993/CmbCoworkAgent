export function fontFamilyKey(family: string): string {
  return family.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase()
}

export function fontStyleKey(style: string): string {
  return fontFamilyKey(style).replace(/[\s_-]+/gu, "")
}

const styleWeights = new Map([
  ["thin", 100],
  ["hairline", 100],
  ["extralight", 200],
  ["ultralight", 200],
  ["light", 300],
  ["regular", 400],
  ["normal", 400],
  ["book", 400],
  ["roman", 400],
  ["medium", 500],
  ["semibold", 600],
  ["demibold", 600],
  ["bold", 700],
  ["extrabold", 800],
  ["ultrabold", 800],
  ["black", 900],
  ["heavy", 900]
])

export function fontStyleAttributes(style: string): { weight: number; italic: boolean } {
  const key = fontStyleKey(style).replace(/italic|oblique|condensed|expanded/gu, "")
  return {
    weight: /^[1-9]\d{2}$|^1000$/u.test(key) ? Number(key) : (styleWeights.get(key) ?? 400),
    italic: /italic|oblique/iu.test(style)
  }
}
