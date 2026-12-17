import { capturePublicUrl } from "../capture-assets"

export function publicCaptureMessage(message: string) {
  return message.replace(/https?:\/\/[^\s'"<>)（）,，]+/gi, capturePublicUrl).slice(0, 600)
}

export function validateCanvasWebUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error("请输入有效的 HTTP 或 HTTPS 网页链接")
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
    throw new Error("仅支持不含账号密码的 HTTP 或 HTTPS 链接")
  return url
}

export function canvasCaptureFetch(
  fetch: (url: string, init: RequestInit) => Promise<Response>
) {
  return async (value: string, init: RequestInit): Promise<Response> => {
    let url = validateCanvasWebUrl(value)
    for (let hop = 0; hop < 10; hop++) {
      init.signal?.throwIfAborted()
      const response = await fetch(url.href, { ...init, redirect: "manual" })
      if (response.type === "opaqueredirect") throw new Error("无法验证资源重定向")
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        if (response.url) validateCanvasWebUrl(response.url)
        return response
      }
      const target = response.headers.get("location")
      await response.body?.cancel()
      if (!target) throw new Error("无法验证资源重定向")
      url = validateCanvasWebUrl(new URL(target, url).href)
    }
    throw new Error("资源重定向次数过多")
  }
}
