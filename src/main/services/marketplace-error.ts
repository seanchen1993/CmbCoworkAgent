import { redactAndTruncateSensitiveText } from "../log-redaction"

export async function readMarketplaceFailure(
  response: Response,
  credential: string
): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ""
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > 4096) return ""
      chunks.push(value)
    }
    const text = Buffer.concat(chunks).toString("utf8").trim()
    const plain = response.headers.get("content-type")?.startsWith("text/plain")
    const body = plain && !text.startsWith("{") ? { message: text } : JSON.parse(text)
    let detail = [body?.detail, body?.message, body?.error].find(
      (value): value is string => typeof value === "string" && Boolean(value.trim())
    )
    if (!detail && Array.isArray(body?.detail)) {
      detail = body.detail
        .slice(0, 3)
        .flatMap((issue: { loc?: unknown; msg?: unknown } | null) => {
          if (typeof issue?.msg !== "string") return []
          const path = Array.isArray(issue.loc)
            ? issue.loc.filter((s) => typeof s === "string").join(".")
            : ""
          return [path ? path + "：" + issue.msg : issue.msg]
        })
        .join("；")
    }
    return detail
      ? redactAndTruncateSensitiveText(detail.replaceAll(credential, "[REDACTED]").trim(), 240)
      : ""
  } catch {
    return ""
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}
