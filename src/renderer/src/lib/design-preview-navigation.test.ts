import { describe, expect, it } from "vitest"
import { DESIGN_PREVIEW_NAVIGATION_SCRIPT } from "./design-preview-navigation"
import {
  normalizeDesignGroupRoutePath,
  resolveDesignGroupRoute,
  validateDesignGroupRoutePath
} from "../../../shared/design-group-route"

type FakeEvent = {
  target: unknown
  defaultPrevented: boolean
  preventDefault: () => void
}

function anchor(href: string, download = false) {
  return {
    localName: "a",
    parentElement: null,
    hasAttribute: (name: string) => name === "href" || (name === "download" && download),
    getAttribute: (name: string) => (name === "href" ? href : null)
  }
}

function harness(locationValues: {
  protocol: string
  href: string
  origin: string
  pathname: string
  search?: string
}) {
  const messages: unknown[] = []
  const nativeCalls: unknown[] = []
  const handlers = new Map<string, (event: FakeEvent) => void>()
  const locationPrototype = {
    assign(href: unknown) {
      nativeCalls.push(["assign", href])
    },
    replace(href: unknown) {
      nativeCalls.push(["replace", href])
    }
  }
  const location = Object.create(locationPrototype) as Record<string, unknown>
  Object.assign(location, { ...locationValues, search: locationValues.search ?? "", hash: "" })
  const history = {
    pushState(...args: unknown[]) {
      nativeCalls.push(["pushState", ...args])
    },
    replaceState(...args: unknown[]) {
      nativeCalls.push(["replaceState", ...args])
    }
  }
  const target = {
    scrollCount: 0,
    scrollIntoView() {
      target.scrollCount++
    }
  }
  const document = {
    documentElement: { getAttribute: () => "preview-1" },
    getElementById: (id: string) => (id === "anchor" ? target : null),
    getElementsByName: () => []
  }
  const window = {
    location,
    parent: { postMessage: (message: unknown) => messages.push(message) },
    addEventListener: (type: string, listener: (event: FakeEvent) => void) =>
      handlers.set(type, listener)
  }
  const run = new Function("window", "document", "history", "URL", DESIGN_PREVIEW_NAVIGATION_SCRIPT)
  run(window, document, history, URL)
  return { window, history, handlers, messages, nativeCalls, target }
}

function dispatch(harnessValue: ReturnType<typeof harness>, type: string, target: unknown) {
  let prevented = false
  const event: FakeEvent = {
    target,
    defaultPrevented: false,
    preventDefault: () => {
      prevented = true
      event.defaultPrevented = true
    }
  }
  harnessValue.handlers.get(type)?.(event)
  return { prevented, event }
}

describe("design preview navigation", () => {
  it("resolves relative routes while preserving query and hash at the protocol boundary", () => {
    expect(normalizeDesignGroupRoutePath("pages/home.html")).toBe("pages/home.html")
    expect(resolveDesignGroupRoute("pages/home.html", "../detail.html?open=1#anchor")).toBe(
      "detail.html"
    )
    expect(
      resolveDesignGroupRoute("pages/list/list.html", "../detail/detail.html?open=1#sec")
    ).toBe("pages/detail/detail.html")
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("design-asset:")
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("about:srcdoc")
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("search:target.search")
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("hash:target.hash")
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("rawHref")
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("},false)")
  })

  it("rejects relative traversal before URL normalization can clamp it", () => {
    expect(
      resolveDesignGroupRoute("pages/list/list.html", "../detail/detail.html?open=1#sec")
    ).toBe("pages/detail/detail.html")
    expect(() => resolveDesignGroupRoute("pages/list/list.html", "../../../secret.html")).toThrow(
      "目标路由不能越界离开当前分组"
    )
  })

  it("intercepts design-asset links, forms, programmatic navigation, and rejects unsafe targets", () => {
    const value = harness({
      protocol: "design-asset:",
      href: "design-asset://preview/pages/list/list.html",
      origin: "design-asset://preview",
      pathname: "/pages/list/list.html"
    })
    const clicked = dispatch(value, "click", anchor("../detail/detail.html?open=1#sec"))
    expect(clicked.prevented).toBe(true)
    expect(value.messages[0]).toMatchObject({
      type: "__design_group_navigate",
      previewInstanceId: "preview-1",
      routePath: "pages/detail/detail.html",
      rawHref: "../detail/detail.html?open=1#sec",
      search: "?open=1",
      hash: "#sec"
    })

    const form = {
      getAttribute: (name: string) => (name === "action" ? "../detail/detail.html?from=form" : null)
    }
    expect(dispatch(value, "submit", form).prevented).toBe(true)
    expect(value.messages.at(-1)).toMatchObject({ search: "?from=form" })

    const location = value.window.location as {
      assign: (href: string) => void
      replace: (href: string) => void
    }
    location.assign("../detail/detail.html?from=assign")
    location.replace("../detail/detail.html?from=replace")
    value.history.pushState({}, "", "../detail/detail.html?from=push")
    value.history.replaceState({}, "", "../detail/detail.html?from=replace-state")
    expect(
      (value.window as { __designNavigate?: (href: string) => boolean }).__designNavigate?.(
        "../detail/detail.html?from=helper"
      )
    ).toBe(true)
    expect(
      value.messages.slice(-5).map((message) => (message as { search: string }).search)
    ).toEqual([
      "?from=assign",
      "?from=replace",
      "?from=push",
      "?from=replace-state",
      "?from=helper"
    ])
    expect(dispatch(value, "click", anchor("https://external.invalid/page")).prevented).toBe(true)
    expect(dispatch(value, "click", anchor("../../../secret.html")).prevented).toBe(true)
    expect(value.messages.at(-1)).toMatchObject({
      rawHref: "../../../secret.html",
      routePath: "secret.html"
    })
    expect(value.nativeCalls).toEqual([])
  })

  it("posts flat-session parent links for host-side group-route resolution", () => {
    const value = harness({
      protocol: "design-asset:",
      href: "design-asset://preview/index.html",
      origin: "design-asset://preview",
      pathname: "/index.html"
    })
    const clicked = dispatch(value, "click", anchor("../detail/detail.html?open=1#sec"))
    expect(clicked.prevented).toBe(true)
    expect(value.messages[0]).toMatchObject({
      type: "__design_group_navigate",
      rawHref: "../detail/detail.html?open=1#sec",
      routePath: "detail/detail.html",
      search: "?open=1",
      hash: "#sec"
    })
    for (const href of ["https://evil.invalid/x", "file:///tmp/x", "/abs.html", "//proto/x"]) {
      const before = value.messages.length
      dispatch(value, "click", anchor(href))
      expect(value.messages.length).toBe(before)
    }
  })

  it("keeps already-prevented events untouched and allows blob/data downloads", () => {
    const value = harness({
      protocol: "design-asset:",
      href: "design-asset://preview/index.html",
      origin: "design-asset://preview",
      pathname: "/index.html"
    })
    const prevented = dispatch(value, "click", anchor("data:text/plain,download", true))
    expect(prevented.prevented).toBe(false)
    const alreadyPrevented: FakeEvent = {
      target: anchor("https://external.invalid"),
      defaultPrevented: true,
      preventDefault: () => {
        throw new Error("must not run")
      }
    }
    value.handlers.get("click")?.(alreadyPrevented)
    expect(value.messages).toEqual([])
  })

  it("activates in about:srcdoc, prevents external form navigation, and scrolls raw hash fragments", () => {
    const value = harness({
      protocol: "about:",
      href: "about:srcdoc",
      origin: "null",
      pathname: ""
    })
    expect(dispatch(value, "click", anchor("https://external.invalid/page")).prevented).toBe(true)
    expect(
      dispatch(value, "submit", { getAttribute: () => "https://external.invalid/submit" }).prevented
    ).toBe(true)
    expect(dispatch(value, "click", anchor("#anchor")).prevented).toBe(true)
    expect(value.window.location.hash).toBe("#anchor")
    expect(value.target.scrollCount).toBe(1)
    expect(value.messages).toEqual([])
    expect((value.window as { __designNavigate?: unknown }).__designNavigate).toBeUndefined()
  })

  it("rejects external and traversal route paths and leaves offline protocols alone", () => {
    expect(() => validateDesignGroupRoutePath("../secret.html")).toThrow()
    expect(() =>
      resolveDesignGroupRoute("pages/home.html", "https://evil.example/x.html")
    ).toThrow()
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("protocol==='design-asset:'")
    expect(DESIGN_PREVIEW_NAVIGATION_SCRIPT).toContain("window.__designNavigate")
    expect(() =>
      resolveDesignGroupRoute("pages/list/list.html", "../../../secret.html")
    ).toThrow("目标路由不能越界离开当前分组")
    const value = harness({
      protocol: "file:",
      href: "file:///tmp/index.html",
      origin: "null",
      pathname: "/tmp/index.html"
    })
    expect(value.handlers.size).toBe(0)
  })
})
