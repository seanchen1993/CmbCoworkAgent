/** Locate a real POSIX heredoc operator, excluding quoted arguments and comments. */
export function findPosixHeredocOperator(source: string): number {
  let quote = ""
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === "\\" && quote !== "'") {
      index++
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      continue
    }
    if (char === "'" || char === '"') {
      quote = char
      continue
    }
    if (char === "#" && (index === 0 || /\s/.test(source[index - 1]))) {
      while (index < source.length && source[index] !== "\n") index++
      continue
    }
    if (char === "<" && source[index + 1] === "<") return index
  }
  return -1
}

/** Preserve executable PowerShell source while removing here-string data and comments. */
export function powerShellExecutionSources(source: string, depth = 0): string[] {
  if (depth > 4) return ["__unresolved_powershell_source__"]
  let quote = ""
  let copied = 0
  let sanitized = ""
  const expansions: string[] = []
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (char === "`" && quote !== "'") {
      index++
      continue
    }
    if (quote) {
      if (char === quote) quote = ""
      continue
    }
    if (char === "<" && source[index + 1] === "#") {
      let nesting = 1
      let end = index + 2
      for (; end < source.length; end++) {
        if (source.slice(end, end + 2) === "<#") {
          nesting++
          end++
        } else if (source.slice(end, end + 2) === "#>") {
          nesting--
          end++
          if (!nesting) break
        }
        if (nesting > 32) return ["__unresolved_powershell_source__"]
      }
      if (nesting) return ["__unresolved_powershell_source__"]
      sanitized += source.slice(copied, index) + " "
      copied = end + 1
      index = end
      continue
    }
    if (char === "#" && (index === 0 || /\s/.test(source[index - 1]))) {
      while (index < source.length && source[index] !== "\n") index++
      continue
    }
    if (
      char === "@" &&
      (source[index + 1] === "'" || source[index + 1] === '"') &&
      /^(?:\r?\n)/.test(source.slice(index + 2))
    ) {
      const delimiter = source[index + 1]
      const bodyStart = index + (source[index + 2] === "\r" ? 4 : 3)
      const rest = source.slice(bodyStart)
      const closing = new RegExp(`^${delimiter}@`, "m").exec(rest)
      if (!closing) return ["__unresolved_powershell_source__"]
      if (delimiter === '"') {
        expansions.push(
          ...shellSubstitutions(rest.slice(0, closing.index), "powershell", depth + 1, true).map(
            (script) => `$(${script})`
          )
        )
      }
      sanitized += source.slice(copied, index) + '"__here_string_data__"'
      copied = bodyStart + closing.index + 2
      index = copied - 1
      continue
    }
    if (char === "'" || char === '"') quote = char
  }
  return [sanitized + source.slice(copied), ...expansions]
}

/** Statically visible executable substitutions. No expansion is ever evaluated. */
export function shellSubstitutions(
  source: string,
  syntax: "posix" | "powershell" | "cmd",
  depth = 0,
  literalQuotes = false
): string[] {
  if (
    depth > 4 ||
    syntax === "cmd" ||
    (!literalQuotes && syntax === "posix" && findPosixHeredocOperator(source) !== -1)
  )
    return []
  if (syntax === "powershell" && !literalQuotes) {
    const sources = powerShellExecutionSources(source, depth)
    if (sources.length !== 1 || sources[0] !== source) {
      return sources.flatMap((piece) => shellSubstitutions(piece, syntax, depth + 1))
    }
  }
  const scripts: string[] = []
  let quote = ""
  for (let index = 0; index < source.length; index++) {
    const char = source[index]
    if (!literalQuotes && quote === "'") {
      if (char === "'") quote = ""
      continue
    }
    const escape = syntax === "posix" ? "\\" : "`"
    if (char === escape) {
      index++
      continue
    }
    if (!literalQuotes && char === "'" && !quote) {
      quote = "'"
      continue
    }
    if (!literalQuotes && char === '"') {
      quote = quote ? "" : '"'
      continue
    }
    if (!literalQuotes && char === "#" && !quote && (index === 0 || /\s/.test(source[index - 1]))) {
      while (index < source.length && source[index] !== "\n") index++
      continue
    }
    if (char === "`" && syntax === "posix") {
      const end = source.indexOf("`", index + 1)
      if (end === -1) return scripts
      scripts.push(source.slice(index + 1, end))
      index = end
      continue
    }
    const opens = char === "$" || (syntax === "posix" && !quote && (char === "<" || char === ">"))
    if (!opens || source[index + 1] !== "(" || source[index + 2] === "(") continue
    const start = index + 2
    let nesting = 1
    let innerQuote = ""
    let end = start
    for (; end < source.length; end++) {
      const inner = source[end]
      if (inner === escape && innerQuote !== "'") {
        end++
        continue
      }
      if (innerQuote) {
        if (inner === innerQuote) innerQuote = ""
        continue
      }
      if (inner === "'" || inner === '"') {
        innerQuote = inner
        continue
      }
      if (inner === "(") nesting++
      if (inner === ")") {
        nesting--
        if (nesting === 0) break
      }
      if (nesting > 32) return scripts
    }
    if (nesting !== 0) return scripts
    const script = source.slice(start, end)
    scripts.push(script, ...shellSubstitutions(script, syntax, depth + 1))
    index = end
    if (scripts.length >= 64) return scripts
  }
  return scripts
}
