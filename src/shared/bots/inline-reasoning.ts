/** Some OpenAI-compatible providers return leading reasoning in the content field. */
export function splitBotInlineReasoning(text: string): { body: string; reasoning: string } {
  const parts: string[] = []
  let body = text
  let start = /^\s*<think>\s*/i.exec(body)
  while (start) {
    const rest = body.slice(start[0].length)
    const end = /<\/think>/i.exec(rest)
    parts.push((end ? rest.slice(0, end.index) : rest).trim())
    body = end ? rest.slice(end.index + end[0].length).trimStart() : ""
    start = /^<think>\s*/i.exec(body)
  }
  return { body, reasoning: parts.join("\n") }
}
