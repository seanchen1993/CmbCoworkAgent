function decodeAttachmentFilename(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
}

/** A length-delimited text body may itself contain a literal closing tag. */
export function declaredAttachmentClosingStart(content: string, openingEnd: number, attrs: string): number | undefined {
  const length = / body_chars="(\d+)"$/.exec(attrs)
  if (!length) return
  const end = openingEnd + 2 + Number(length[1])
  return content[openingEnd + 1] === "\n" && Number.isSafeInteger(end) && content.startsWith("\n</attachment>", end) ? end + 1 : -1
}

export function attachmentClosingStart(content: string, openingEnd: number, attrs: string): number {
  return declaredAttachmentClosingStart(content, openingEnd, attrs) ?? content.indexOf("</attachment>", openingEnd + 1)
}

/** Walk top-level envelopes once. Generated bodies may contain complete example envelopes. */
export function* userAttachmentSpans(content: string) {
  const opener = /<attachment\s+filename="([^"]*)"/g
  const close = "</attachment>"
  const lastTagEnd = content.lastIndexOf(">")
  let match: RegExpExecArray | null
  while ((match = opener.exec(content))) {
    if (opener.lastIndex > lastTagEnd) break
    const openingEnd = content.indexOf(">", opener.lastIndex)
    let lastAttribute = openingEnd - 1
    while (lastAttribute >= opener.lastIndex && /\s/.test(content[lastAttribute])) lastAttribute -= 1
    const selfClosing = lastAttribute >= opener.lastIndex && content[lastAttribute] === "/"
    const attrs = content.slice(opener.lastIndex, openingEnd)
    const declared = selfClosing ? undefined : declaredAttachmentClosingStart(content, openingEnd, attrs)
    const closingStart = selfClosing ? -1 : declared ?? content.indexOf(close, openingEnd + 1)
    const incomplete = !selfClosing && closingStart < 0
    const end = selfClosing ? openingEnd + 1 : incomplete ? content.length : closingStart + close.length
    yield { start: match.index, end, openingEnd, closingStart, filename: match[1], attrs, incomplete, selfClosing, framed: declared !== undefined }
    opener.lastIndex = end
  }
}

/** Keep legacy command parsing offsets while hiding tags quoted inside length-framed attachments. */
export function maskFramedAttachmentBodies(content: string): string {
  if (!content.includes(' body_chars="')) return content
  const chunks: string[] = []
  let end = 0
  for (const span of userAttachmentSpans(content)) {
    if (!span.framed || span.incomplete) continue
    const start = span.openingEnd + 2
    const bodyEnd = span.closingStart - 1
    chunks.push(content.slice(end, start), " ".repeat(bodyEnd - start))
    end = bodyEnd
  }
  return chunks.length ? chunks.join("") + content.slice(end) : content
}

/** Project the transport payload in a user message to the text mounted by the chat bubble. */
export function projectUserAttachmentContent(content: string): { text: string; incomplete: boolean } {
  if (!content.includes("<attachment ")) return { text: content, incomplete: false }
  const fileNames: string[] = []
  const textParts: string[] = []
  let end = 0, incomplete = false
  for (const span of userAttachmentSpans(content)) {
    fileNames.push(`📎 ${decodeAttachmentFilename(span.filename)}`)
    textParts.push(content.slice(end, span.start))
    end = span.end
    incomplete = span.incomplete
  }
  textParts.push(content.slice(end))
  const textOnly = textParts.join("").trim()

  return {
    text: fileNames.length > 0 ? `${fileNames.join("\n")}\n\n${textOnly}`.trim() : textOnly,
    incomplete
  }
}

/** Structured transcript text stops legacy XML projection from consuming user-authored examples. */
export interface DisplayControls {
  skill: boolean
  browser: boolean
  fileInfoPositions?: number[]
}

// V2 author text may itself contain complete transport examples. Only the
// separately supplied outer controls are decorations. Legacy strings have no layout.
export function displayControls(content: unknown): DisplayControls | undefined {
  if (attachmentDisplayText(content) === undefined || !Array.isArray(content)) return
  return readControls(content[0].attachmentControls)
}

function readControls(value: unknown): DisplayControls {
  const flags = value as Partial<DisplayControls> | undefined
  const positions = flags?.fileInfoPositions
  return {
    skill: flags?.skill === true, browser: flags?.browser === true,
    ...(Array.isArray(positions) && positions.length && positions.every(i => Number.isSafeInteger(i) && i >= 0)
      ? { fileInfoPositions: positions } : {})
  }
}

export function attachmentDisplayBlock(text: string, ranges?: unknown, controls?: DisplayControls) {
  return { type: "text" as const, text, attachmentLayoutVersion: 2 as const,
    ...(controls?.skill || controls?.browser || controls?.fileInfoPositions?.length ? { attachmentControls: controls } : {}),
    ...(Array.isArray(ranges) && ranges.length ? { attachmentLabelRanges: ranges } : {}) }
}

export function checkpointDisplayContent(visible: string, layoutVersion: unknown, ranges?: unknown, controls?: unknown) {
  return layoutVersion === 2 ? [attachmentDisplayBlock(visible, ranges, readControls(controls))] : visible
}

/** Re-edit only the authored text. Old or rewritten rows have no proven label bounds. */
export function attachmentEditText(content: unknown) {
  const text = attachmentDisplayText(content)
  if (text === undefined || !Array.isArray(content)) return
  const ranges = content[0].attachmentLabelRanges
  if (!Array.isArray(ranges)) return text
  let end = 0, result = ""
  for (const range of ranges) {
    if (!Array.isArray(range) || range.length !== 2) return text
    const [start, next] = range
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(next) || start < end ||
        next <= start + 3 || next > text.length || !text.startsWith("📎 ", start)) return text
    result += text.slice(end, start)
    end = next
  }
  return result + text.slice(end)
}

export function attachmentDisplayText(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length !== 1) return
  const block = content[0]
  return block?.type === "text" && block.attachmentLayoutVersion === 2 && typeof block.text === "string" ? block.text : undefined
}

/** A provider hook may replace the input. Keep its admitted text and the transcript's layout. */
export function admittedTranscriptContent(stored: unknown, admitted: string) {
  const visible = attachmentDisplayText(stored)
  if (visible === undefined) return admitted
  return visible === admitted && Array.isArray(stored) ? stored : [attachmentDisplayBlock(admitted)]
}

export function cleanUserAttachmentContentForDisplay(content: string): string {
  return projectUserAttachmentContent(content).text
}
