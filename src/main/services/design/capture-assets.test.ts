import { afterEach, describe, expect, it, vi } from "vitest"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { localizeCaptureAssets, capturePublicUrl } from "./capture-assets"

const directories: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  for (const directory of directories.splice(0))
    await fs.rm(directory, { recursive: true, force: true })
})
async function directory() {
  const value = await fs.mkdtemp(path.join(os.tmpdir(), "capture-assets-"))
  directories.push(value)
  return value
}

describe("captured design resources", () => {
  it("keeps the page and working stylesheet when Canvas stylesheets fail", async () => {
    const output = await directory()
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/ok.css")) {
        return new Response('@import "/missing-import.css?token=secret";p{color:green}', {
          headers: { "content-type": "text/css" }
        })
      }
      return new Response(null, { status: 404 })
    })
    const result = await localizeCaptureAssets({
      html: `<link rel="stylesheet" href="/missing.css?token=secret">
        <link rel="stylesheet" href="/ok.css"><p>Keep this</p>`,
      pageUrl: "https://site.test/page",
      directory: output,
      signal: new AbortController().signal,
      bestEffortStylesheets: true,
      fetch
    })
    expect(result.html).toContain("Keep this")
    expect(result.html.match(/rel="stylesheet"/g)).toHaveLength(1)
    expect(result.resources).toHaveLength(1)
    const savedSheet = await fs.readFile(path.join(output, result.resources[0].file), "utf8")
    expect(savedSheet).toBe("p{color:green}")
    expect(result.warnings.filter(({ code }) => code === "resource_missing")).toHaveLength(2)
    expect(JSON.stringify(result.warnings)).not.toContain("token=secret")
  })

  it("saves recursive CSS, inline styles, fonts and images with local references and deduplication", async () => {
    const output = await directory()
    const responses: Record<string, [string, string]> = {
      "https://site.test/css/main.css": [
        '@import "sub/other.css";body{background:url(../image.svg)}',
        "text/css"
      ],
      "https://site.test/css/sub/other.css": [
        "@font-face{font-family:test;src:url(../../font.woff2)}.title{color:red}",
        "text/css"
      ],
      "https://site.test/font.woff2": ["font-content", "font/woff2"],
      "https://site.test/image.svg": [
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
        "image/svg+xml"
      ]
    }
    const fetch = vi.fn(
      async (url: string) =>
        new Response(responses[url]?.[0], {
          status: responses[url] ? 200 : 404,
          headers: { "content-type": responses[url]?.[1] || "text/plain" }
        })
    )
    const result = await localizeCaptureAssets({
      directory: output,
      pageUrl: "https://site.test/page",
      signal: new AbortController().signal,
      fetch,
      html: '<html><head><link rel="stylesheet" href="/css/main.css"></head><body style="background:url(/image.svg)"><img src="/image.svg"></body></html>'
    })
    expect(result.warnings).toEqual([])
    expect(result.resources).toHaveLength(4)
    expect(result.html).not.toContain("https://")
    expect(result.html).toContain("assets/")
    const css = (
      await Promise.all(
        (await fs.readdir(path.join(output, "assets")))
          .filter((file) => file.endsWith(".css"))
          .map((file) => fs.readFile(path.join(output, "assets", file), "utf8"))
      )
    ).join("\n")
    expect(css).not.toMatch(/\.\.\/|https?:/)
    expect(css).toContain(".woff2")
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(fetch.mock.calls[0]?.[0]).toBe("https://site.test/css/main.css")
  })

  it("fails for missing critical styles but allows a missing image with an explicit warning", async () => {
    const common = {
      directory: await directory(),
      pageUrl: "https://site.test/",
      signal: new AbortController().signal,
      fetch: async () => new Response("missing", { status: 404 })
    }
    await expect(
      localizeCaptureAssets({
        ...common,
        html: '<link rel="stylesheet" href="/private.css?token=secret">'
      })
    ).rejects.toThrow("关键样式")
    const result = await localizeCaptureAssets({
      ...common,
      html: '<img src="/missing?token=secret">'
    })
    expect(result.warnings[0].code).toBe("resource_missing")
    expect(JSON.stringify(result)).not.toContain("secret")
    expect(result.html).toContain("data:image/svg+xml")
  })

  it("bounds streamed resources, handles CSS cycles and observes cancellation", async () => {
    const common = {
      directory: await directory(),
      pageUrl: "https://site.test/",
      signal: new AbortController().signal
    }
    const bounded = await localizeCaptureAssets({
      ...common,
      html: '<img src="large">',
      limits: { perFile: 4 },
      fetch: async () =>
        new Response(new Uint8Array(10), { headers: { "content-type": "image/png" } })
    })
    expect(bounded.warnings[0].code).toBe("resource_missing")
    const cycle = await localizeCaptureAssets({
      ...common,
      html: '<link rel="stylesheet" href="/a.css">',
      fetch: async () =>
        new Response('@import url("/a.css");p{color:red}', {
          headers: { "content-type": "text/css" }
        })
    })
    expect(cycle.warnings[0].code).toBe("css_cycle")
    const controller = new AbortController()
    controller.abort(new Error("cancel"))
    await expect(
      localizeCaptureAssets({
        ...common,
        signal: controller.signal,
        html: '<img src="image">',
        fetch: vi.fn()
      })
    ).rejects.toThrow("cancel")
  })

  it("removes credentials, query strings and fragments from persisted source URLs", () => {
    expect(capturePublicUrl("https://name:password@site.test/page?token=secret#key")).toBe(
      "https://site.test/page"
    )
  })

  it("times out stalled headers and body reads and starts queued CSS URLs only when a slot opens", async () => {
    const output = await directory()
    vi.useFakeTimers()
    const cancelBody = vi.fn()
    let eightStarted!: () => void
    const started = new Promise<void>((resolve) => {
      eightStarted = resolve
    })
    const signals = new Map<string, AbortSignal>()
    const fetch = vi.fn(async (url: string, init: RequestInit): Promise<Response> => {
      const name = new URL(url).pathname
      if (name === "/parallel.css") {
        return new Response(
          `p{background:${["headers", "body", ...Array.from({ length: 6 }, (_, index) => index), "queued"]
            .map((name) => `url(/${name})`).join(",")}}`,
          { headers: { "content-type": "text/css" } }
        )
      }
      signals.set(name, init.signal!)
      if (signals.size === 8) eightStarted()
      if (name === "/body")
        return new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(new Uint8Array([1])),
            cancel: cancelBody
          })
        )
      if (name !== "/queued") return new Promise<Response>(() => {})
      return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', {
        headers: { "content-type": "image/svg+xml" }
      })
    })
    const capture = localizeCaptureAssets({
      directory: output,
      pageUrl: "https://site.test/",
      signal: new AbortController().signal,
      html: '<link rel="stylesheet" href="/parallel.css">',
      fetch
    })
    await started
    await vi.advanceTimersByTimeAsync(7_999)
    expect(signals.size).toBe(8)
    expect(signals.get("/headers")?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const result = await capture
    expect(cancelBody).toHaveBeenCalledOnce()
    expect(signals.get("/headers")?.aborted).toBe(true)
    expect(signals.get("/body")?.aborted).toBe(true)
    expect(signals.get("/queued")?.aborted).toBe(false)
    expect(result.warnings).toHaveLength(8)
    expect(
      result.warnings.every(
        ({ code, message }) => code === "resource_missing" && message.includes("资源下载超时")
      )
    ).toBe(true)
    expect(result.resources.some(({ source }) => source.endsWith("/queued"))).toBe(true)
  })

  it("rejects active and queued requests with the job cancellation reason", async () => {
    const output = await directory()
    const controller = new AbortController()
    const active: AbortSignal[] = []
    let eightStarted!: () => void
    const started = new Promise<void>((resolve) => {
      eightStarted = resolve
    })
    const fetch = vi.fn((_url: string, init: RequestInit) => {
      active.push(init.signal!)
      if (active.length === 8) eightStarted()
      return new Promise<Response>(() => {})
    })
    const capture = localizeCaptureAssets({
      directory: output,
      pageUrl: "https://site.test/",
      signal: controller.signal,
      html: Array.from({ length: 10 }, (_, i) => `<img src="/${i}">`).join(""),
      preferSessionCache: true,
      fetch
    })
    await started
    const reason = new Error("cancel capture")
    const rejection = expect(capture).rejects.toBe(reason)
    controller.abort(reason)
    await rejection
    expect(fetch).toHaveBeenCalledTimes(8)
    expect(active.every((signal) => signal.reason === reason)).toBe(true)
    expect(await fs.readdir(output)).toEqual([])
  })

  it("reports the redacted URL and cause when critical CSS shares an optional cached failure", async () => {
    const fetch = vi.fn(async () => new Response("missing", { status: 404 }))
    await expect(
      localizeCaptureAssets({
        directory: await directory(),
        pageUrl: "https://site.test/",
        signal: new AbortController().signal,
        html: '<img src="/shared?token=secret"><link rel="Stylesheet" href="/shared?token=secret">',
        fetch
      })
    ).rejects.toThrow("无法保存关键样式：https://site.test/shared（HTTP 404）")
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("localizes quoted CSS candidates and legacy backgrounds while preserving SVG fragments", async () => {
    const output = await directory()
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith("/theme.css")) {
        const response = new Response(
          'p{background:image-set("icon.svg" type("image/svg+xml") 1x,url(icon.svg) 2x)}',
          {
            headers: { "content-type": "text/css" }
          }
        )
        Object.defineProperty(response, "url", { value: "https://cdn.test/redirected/theme.css" })
        return response
      }
      return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"/>', {
        headers: { "content-type": "image/svg+xml" }
      })
    })
    const result = await localizeCaptureAssets({
      directory: output,
      pageUrl: "https://site.test/",
      signal: new AbortController().signal,
      html: `<link rel="Stylesheet" href="/theme.css">
        <style data-design-capture-sheet-base="https://site.test/styles/theme.css?private=value">
          p{background:-webkit-image-set("icon.svg" 1x);content:"\\3c /style>"}
        </style>
        <body background="/wall.svg"><table><tr><td background="/wall.svg"></td></tr></table>
        <img src="#fragment"><svg><use href="#symbol"></use></svg></body>`,
      fetch
    })
    expect(result.warnings).toEqual([])
    expect(result.html).toMatch(/-webkit-image-set\("assets\/[a-f0-9]+\.svg"/)
    expect(result.html.match(/background="assets\/[a-f0-9]+\.svg"/g)).toHaveLength(2)
    expect(result.html).toContain('<img><svg><use href="#symbol">')
    expect(result.html).not.toContain("private=value")
    expect(result.html.match(/<\/style>/gi)).toHaveLength(1)
    const cssFile = result.resources.find(({ file }) => file.endsWith(".css"))!.file
    const css = await fs.readFile(path.join(output, cssFile), "utf8")
    expect(css).toMatch(/image-set\("[a-f0-9]+\.svg"\s*type\("image\/svg\+xml"\)/)
    expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual([
      "https://cdn.test/redirected/icon.svg",
      "https://site.test/styles/icon.svg",
      "https://site.test/theme.css",
      "https://site.test/wall.svg"
    ])
  })

  it("uses image placeholders for empty and non-image responses and only infers raster types", async () => {
    const output = await directory()
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'
    const bodies: Record<string, [BodyInit, string]> = {
      "/empty": ["", "image/png"],
      "/json": ['{"error":true}', "application/json"],
      "/untyped.svg": [svg, "application/octet-stream"],
      "/typed": [svg, "image/svg+xml"],
      "/raster": [
        new Uint8Array(Buffer.from("89504e470d0a1a0a", "hex")),
        "application/octet-stream"
      ],
      "/alias": [new Uint8Array([0xff, 0xd8, 0xff]), "image/pjpeg"]
    }
    const result = await localizeCaptureAssets({
      directory: output,
      pageUrl: "https://site.test/",
      signal: new AbortController().signal,
      html: `<img src="/empty"><input type="image" src="/json"><video poster="/json"></video>
        <img src="/untyped.svg"><img src="/typed"><img src="/raster"><img src="/alias">`,
      fetch: async (url) => {
        const [body, mime] = bodies[new URL(url).pathname]
        return new Response(body, { headers: { "content-type": mime } })
      }
    })
    expect(result.html.match(/data:image\/svg\+xml/g)).toHaveLength(4)
    expect(result.warnings.map(({ code }) => code)).toEqual(Array(3).fill("resource_missing"))
    const saved = await fs.readdir(path.join(output, "assets"))
    expect(saved.map((file) => path.extname(file)).sort()).toEqual([".jpg", ".png", ".svg"])
  })
})

it("localizes a frame tree with shared resource budgets and per-frame blob readers", async () => {
  const output = await directory()
  const fetch = vi.fn(async (url: string) => new Response(url.endsWith(".css") ? 'p{background:url(./shared.svg)}' : '<svg xmlns="http://www.w3.org/2000/svg"/>', { headers: { "content-type": url.endsWith(".css") ? "text/css" : "image/svg+xml" } }))
  const readBlob = vi.fn(async () => 'data:image/svg+xml,%3Csvg xmlns="http://www.w3.org/2000/svg"/%3E')
  const result = await localizeCaptureAssets({
    directory: output, pageUrl: "https://parent.test/root", signal: new AbortController().signal, fetch, readBlob,
    html: '<h1>父页面</h1><iframe data-design-capture-frame="f_1" src="frames/f_1.html"></iframe><iframe data-design-capture-frame="f_9" src="frames/f_9.html"></iframe>',
    frames: [
      { id: "f_1", url: "https://child.test/path/page", html: '<link rel="stylesheet" href="app.css"><img src="shared.svg"><iframe data-design-capture-frame="f_2" src="frames/f_2.html"></iframe>' },
      { id: "f_2", url: "about:srcdoc", baseUrl: "https://child.test/path/page", html: '<p>嵌套页面</p><img src="shared.svg"><img src="blob:https://child.test/image">' }
    ]
  })
  expect(result.html).toContain('src="frames/f_1.html"')
  expect(result.html).not.toContain('src="frames/f_9.html"')
  expect(result.frames?.find(frame => frame.id === "f_1")?.html).toContain('src="../frames/f_2.html"')
  expect(result.frames?.find(frame => frame.id === "f_2")?.html).toContain('src="../assets/')
  expect(readBlob).toHaveBeenCalledWith("blob:https://child.test/image", "f_2")
  expect(fetch.mock.calls.filter(([url]) => url === "https://child.test/path/shared.svg")).toHaveLength(1)
})

const pixel = () =>
  new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', {
    headers: { "content-type": "image/svg+xml" }
  })
const stylesheet = (css: string) => new Response(css, { headers: { "content-type": "text/css" } })

it("finishes stylesheet discovery across frames before starting high-priority and ordinary images", async () => {
  const fetch = vi.fn(async (url: string) => {
    switch (new URL(url).pathname) {
      case "/main.css":
        return stylesheet('@import "/nested.css";p{background:url(/background.svg)}')
      case "/child.css":
      case "/nested.css":
        return stylesheet("p{color:red}")
      default:
        return pixel()
    }
  })
  const onProgress = vi.fn()
  const result = await localizeCaptureAssets({
    directory: await directory(),
    pageUrl: "https://site.test/",
    signal: new AbortController().signal,
    html: '<img src="/ordinary.svg"><img src="/main.css"><link rel="stylesheet" href="/main.css#theme"><iframe data-design-capture-frame="f_1" src="frames/f_1.html"></iframe>',
    frames: [
      {
        id: "f_1",
        url: "https://site.test/frame",
        html: '<style>@import "/child.css";</style><img fetchpriority="high" src="/high.svg">'
      }
    ],
    fetch,
    onProgress
  })
  const paths = fetch.mock.calls.map(([url]) => new URL(url).pathname)
  const stylesheetPaths = ["/main.css", "/child.css", "/nested.css"]
  expect(paths.slice(0, stylesheetPaths.length).sort()).toEqual(stylesheetPaths.sort())
  const firstImage = paths.findIndex((path) => !stylesheetPaths.includes(path))
  expect(firstImage).toBe(stylesheetPaths.length)
  expect(paths.indexOf("/high.svg")).toBeGreaterThanOrEqual(firstImage)
  expect(paths.indexOf("/high.svg")).toBeLessThan(paths.indexOf("/ordinary.svg"))
  expect(paths.indexOf("/high.svg")).toBeLessThan(paths.indexOf("/background.svg"))
  expect(result.html).toContain('src="data:image/svg+xml')
  expect(result.html).toMatch(/href="assets\/[^"]+\.css#theme"/)
  expect(onProgress).toHaveBeenLastCalledWith({ completed: 6, total: 6 })
})

it.each(["headers", "body"])(
  "allows critical stylesheet %s to run for 15 seconds",
  async (stall) => {
    const output = await directory()
    vi.useFakeTimers()
    let started!: (signal: AbortSignal) => void
    const active = new Promise<AbortSignal>((resolve) => {
      started = resolve
    })
    const cancelBody = vi.fn()
    const capture = localizeCaptureAssets({
      directory: output,
      pageUrl: "https://site.test/",
      signal: new AbortController().signal,
      html: '<img src="/shared.css"><link rel="stylesheet" href="/shared.css">',
      preferSessionCache: true,
      fetch: async (_url, init) => {
        started(init.signal!)
        return stall === "headers"
          ? new Promise<Response>(() => {})
          : new Response(new ReadableStream({ cancel: cancelBody }), {
              headers: { "content-type": "text/css" }
            })
      }
    })
    const rejected = expect(capture).rejects.toThrow(
      "无法保存关键样式：https://site.test/shared.css（资源下载超时（15 秒））"
    )
    const signal = await active
    await vi.advanceTimersByTimeAsync(14_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await rejected
    expect(signal.aborted).toBe(true)
    expect(cancelBody).toHaveBeenCalledTimes(stall === "body" ? 1 : 0)
  }
)

it("uses default caching for transport errors and reloads unusable cache responses in the same slot", async () => {
  const cancelRejectedBody = vi.fn()
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (init.cache !== "force-cache")
      return url.endsWith(".css") ? stylesheet("p{color:green}") : pixel()
    switch (new URL(url).pathname) {
      case "/transport.svg":
        throw new Error("net::ERR_CACHE_MISS")
      case "/404.svg":
        return new Response(new ReadableStream({ cancel: cancelRejectedBody }), { status: 404 })
      case "/login.svg":
        return new Response("<html>Sign in</html>", { headers: { "content-type": "text/html" } })
      case "/script.svg":
        return new Response("code", { headers: { "content-type": "text/javascript" } })
      case "/empty.svg":
        return new Response("", { headers: { "content-type": "image/svg+xml" } })
      default:
        return pixel()
    }
  })
  const paths = ["/transport.svg", "/404.svg", "/login.svg", "/script.svg", "/empty.svg"]
  const result = await localizeCaptureAssets({
    directory: await directory(),
    pageUrl: "https://site.test/",
    signal: new AbortController().signal,
    html: '<iframe data-design-capture-frame="f_1" src="frames/f_1.html"></iframe>',
    frames: [
      {
        id: "f_1",
        url: "https://site.test/frame",
        baseUrl: "https://site.test/styles/",
        html:
          '<link rel="stylesheet" href="theme.css">' +
          paths.map((url) => `<img src="${url}">`).join("")
      }
    ],
    fetch,
    preferSessionCache: true
  })
  expect(result.warnings).toEqual([])
  expect(result.resources).toHaveLength(6)
  expect(cancelRejectedBody).toHaveBeenCalledOnce()
  for (const pathname of ["/styles/theme.css", ...paths]) {
    const calls = fetch.mock.calls.filter(([url]) => new URL(url).pathname === pathname)
    expect(calls.map(([, init]) => init.cache)).toEqual([
      "force-cache",
      pathname === "/transport.svg" ? "default" : "reload"
    ])
    expect(calls[0][1].signal).toBe(calls[1][1].signal)
    for (const [, init] of calls)
      expect(init).toMatchObject({
        credentials: "include",
        referrer: "https://site.test/styles/",
        referrerPolicy: "strict-origin-when-cross-origin"
      })
  }
})

it("does not retry size limit failures or extend the request deadline on fallback", async () => {
  const output = await directory()
  vi.useFakeTimers()
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith("/large"))
      return new Response("asset", { headers: { "content-length": "11" } })
    if (init.cache === "force-cache") {
      await new Promise((resolve) => setTimeout(resolve, 7_000))
      throw new Error("net::ERR_FAILED")
    }
    return new Promise<Response>(() => {})
  })
  const capture = localizeCaptureAssets({
    directory: output,
    pageUrl: "https://site.test/",
    signal: new AbortController().signal,
    html: '<img src="/slow"><img src="/large">',
    limits: { perFile: 10 },
    fetch,
    preferSessionCache: true
  })
  await vi.advanceTimersByTimeAsync(7_999)
  expect(fetch.mock.calls.map(([url, init]) => [new URL(url).pathname, init.cache])).toEqual([
    ["/slow", "force-cache"],
    ["/large", "force-cache"],
    ["/slow", "default"]
  ])
  const fallbackSignal = fetch.mock.calls[2][1].signal!
  expect(fallbackSignal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(fallbackSignal.aborted).toBe(true)
  const result = await capture
  expect(result.warnings.map(({ message }) => message).join("\n")).toMatch(/大小限制[\s\S]*8 秒/)
})

it("does not retry reported transport aborts or timeouts and redacts signed error URLs", async () => {
  const fetch = vi.fn(async (url: string) => {
    const pathname = new URL(url).pathname
    if (pathname === "/aborted") throw new DOMException("aborted", "AbortError")
    if (pathname === "/timed-out") throw new Error("net::ERR_CONNECTION_TIMED_OUT")
    throw new Error(`failed to load ${url}`)
  })
  const result = await localizeCaptureAssets({
    directory: await directory(),
    pageUrl: "https://site.test/",
    signal: new AbortController().signal,
    html: '<img src="/aborted"><img src="/timed-out"><img src="/signed?secret=one,two">',
    fetch,
    preferSessionCache: true
  })
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/aborted", "/timed-out", "/signed", "/signed"
  ])
  expect(JSON.stringify(result)).not.toMatch(/secret|one,two/)
})

it("cuts off queued and active optional work, keeps completed assets, and reserves a budget warning", async () => {
  const output = await directory()
  vi.useFakeTimers()
  let resolveLate!: (response: Response) => void
  const late = new Promise<Response>((resolve) => {
    resolveLate = resolve
  })
  let resolveBlob!: (value: string) => void
  const blob = new Promise<string>((resolve) => {
    resolveBlob = resolve
  })
  let kept!: () => void
  const completedAsset = new Promise<void>((resolve) => {
    kept = resolve
  })
  const cancelLate = vi.fn()
  const cancelBody = vi.fn()
  const fetch = vi.fn(async (url: string) => {
    switch (new URL(url).pathname) {
      case "/main.css":
        return stylesheet("p{background:url(/css-pending)}")
      case "/kept.svg":
        return pixel()
      case "/late":
        return late
      case "/body":
        return new Response(new ReadableStream({ cancel: cancelBody }), {
          headers: { "content-type": "image/svg+xml" }
        })
      default:
        return new Promise<Response>(() => {})
    }
  })
  const invalid = Array.from(
    { length: 84 },
    (_, index) => `<img src="https://user:secret@site.test/invalid-${index}?token=secret">`
  ).join("")
  const queued = Array.from({ length: 8 }, (_, index) => `<img src="/queue-${index}">`).join("")
  const capture = localizeCaptureAssets({
    directory: output,
    pageUrl: "https://site.test/",
    signal: new AbortController().signal,
    html: `<head><link rel="stylesheet" href="/main.css"></head><img src="/kept.svg"><img src="/late"><img src="/body"><img src="blob:https://site.test/blob">${invalid}${queued}`,
    optionalBudgetMs: 100,
    fetch,
    readBlob: () => blob,
    onProgress: ({ completed }) => {
      if (completed === 1) kept()
    }
  })
  await completedAsset
  await vi.advanceTimersByTimeAsync(100)
  const result = await capture
  expect(result.warnings).toHaveLength(80)
  expect(result.warnings.at(-1)).toMatchObject({ code: "resource_soft_budget" })
  expect(result.html).toContain('src="data:image/svg+xml')
  expect(result.html).not.toMatch(/secret|\/queue-|https:\/\/site.test/)
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/queue-7"))).toBe(false)
  expect(cancelBody).toHaveBeenCalledOnce()
  const css = result.resources.find(({ source }) => source.endsWith("/main.css"))!
  expect(await fs.readFile(path.join(output, css.file), "utf8")).toContain("url(data:,)")
  const saved = await fs.readdir(path.join(output, "assets"))
  expect(saved).toHaveLength(2)
  resolveLate(
    new Response(new ReadableStream({ cancel: cancelLate }), {
      headers: { "content-type": "image/svg+xml" }
    })
  )
  resolveBlob("data:image/svg+xml,%3Csvg%2F%3E")
  await vi.advanceTimersByTimeAsync(0)
  expect(cancelLate).toHaveBeenCalledOnce()
  expect(await fs.readdir(path.join(output, "assets"))).toEqual(saved)
  expect(result.resources).toHaveLength(2)
})

it("keeps critical stylesheets working after an immediate optional cutoff", async () => {
  const fetch = vi.fn(async () => stylesheet("p{color:green}"))
  const result = await localizeCaptureAssets({
    directory: await directory(),
    pageUrl: "https://site.test/",
    signal: new AbortController().signal,
    html: '<img src="/photo.svg"><link rel="stylesheet" href="/main.css">',
    optionalBudgetMs: 0,
    fetch
  })
  expect(result.resources.map(({ source }) => source)).toEqual(["https://site.test/main.css"])
  expect(result.warnings).toMatchObject([{ code: "resource_soft_budget" }])
  expect(fetch).toHaveBeenCalledOnce()
})

it("isolates a child-only stylesheet failure and substitutes its parent's iframe", async () => {
  const fetch = vi.fn(async (url: string) =>
    url.includes("/missing.css")
      ? new Response(null, { status: 404 })
      : stylesheet("p{color:green}")
  )
  const result = await localizeCaptureAssets({
    directory: await directory(),
    pageUrl: "https://site.test/",
    signal: new AbortController().signal,
    html: '<link rel="stylesheet" href="/main.css"><iframe data-design-capture-frame="f_1" src="frames/f_1.html"></iframe>',
    frames: [
      {
        id: "f_1",
        url: "https://site.test/frame",
        html: '<p>Parent frame</p><iframe style="width:10px" data-design-capture-frame="f_2" src="frames/f_2.html"></iframe>'
      },
      {
        id: "f_2",
        url: "https://site.test/nested",
        html: '<link rel="stylesheet" href="/missing.css?signature=secret"><img src="/discard.svg">'
      }
    ],
    fetch
  })
  expect(result.html).toContain('src="frames/f_1.html"')
  expect(result.frames).toMatchObject([
    { id: "f_1", html: expect.stringContaining('<div style="width:10px">嵌入内容暂不可读取</div>') }
  ])
  expect(result.warnings).toContainEqual(
    expect.objectContaining({
      code: "frame_resources",
      message: expect.stringContaining("https://site.test/missing.css（HTTP 404）")
    })
  )
  expect(JSON.stringify(result)).not.toContain("secret")
  expect(fetch.mock.calls.map(([url]) => new URL(url).pathname)).toEqual([
    "/main.css",
    "/missing.css"
  ])
})
