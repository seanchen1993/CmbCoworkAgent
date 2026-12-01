// Generate a bounded set of possible whole titles. SQLite checks these names against
// its audience-specific index; the cost of extracting names is independent of task count.
let segmenter: Intl.Segmenter | undefined
export function workTitleCandidates(message: string): string[] {
  const excerpt = message.length <= 768 ? message : message.slice(0, 512) + "\n" + message.slice(-256)
  const quotes = new Set<string>()
  const phrases = new Set<string>()
  for (const match of excerpt.matchAll(/「([^」\n]{1,160})」|《([^》\n]{1,160})》|“([^”\n]{1,160})”|"([^"\n]{1,160})"|『([^』\n]{1,160})』/gu)) {
    const title = match.slice(1).find(Boolean)?.trim()
    if (title) quotes.add(title)
  }
  segmenter ??= new Intl.Segmenter("zh", { granularity: "word" })
  for (const clause of excerpt.split(/[，。！？、；：,!?;:\n「」《》“”"『』]/u)) {
    const text = clause.trim()
    if (!text) continue
    if (text.length >= 2 && text.length <= 160) phrases.add(text)
    const words = Array.from(segmenter.segment(text)).filter(word => word.isWordLike)
    for (let start = 0; start < words.length && phrases.size < 192; start++) {
      for (let end = start; end < Math.min(start + 6, words.length); end++) {
        const name = text.slice(words[start].index, words[end].index + words[end].segment.length)
        if (name.length >= 2 && name.length <= 160) phrases.add(name)
      }
    }
  }
  // Quoted titles first, then the most specific complete title mentioned.
  const names = new Map<string, string>()
  for (const name of [...quotes, ...[...phrases].sort((a, b) => b.length - a.length)]) {
    // Match SQLite's ASCII NOCASE collation without changing non-ASCII titles.
    const key = name.replace(/[A-Z]/g, char => char.toLowerCase())
    if (!names.has(key)) names.set(key, name)
    if (names.size === 192) break
  }
  return [...names.values()]
}
