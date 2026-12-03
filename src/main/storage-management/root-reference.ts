export function storageRootReference(source: string) {
  const folded = (value: string) =>
    process.platform === "win32" ? value.replaceAll("\\", "/").toLowerCase() : value
  const oldRoot = folded(source)
  return (text: string) => {
    const normalized = folded(text.replace(/\\+/g, "\\"))
    for (
      let pos = normalized.indexOf(oldRoot);
      pos !== -1;
      pos = normalized.indexOf(oldRoot, pos + oldRoot.length)
    ) {
      const before = normalized[pos - 1]
      const after = normalized[pos + oldRoot.length]
      // A component ends at a separator, the end of the value or the end of a quoted
      // path. Names such as "data-projects" and "data projects" are separate workspaces.
      if (!after || after < " " || /[/"<>|?:*]/.test(after)) return true
      if (before === after && (after === "'" || after === "`")) return true
      // Keep unquoted command arguments detectable (for example "cd C:/data && ...").
      if (before && !/["'/]/.test(before) && before !== "`" && /[\s;&,()]/.test(after)) return true
    }
    return false
  }
}
